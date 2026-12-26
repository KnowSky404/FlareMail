import { isInboundMessageId, sanitizeContentDisposition } from '$lib/domain/mail';
import {
  attachmentArrayBuffer, AttachmentIntegrityError, MAX_ATTACHMENT_INTEGRITY_BYTES, verifyAttachmentObject
} from '$lib/server/attachment-integrity';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { findOwnedAttachment, type AttachmentTarget } from '$lib/server/db/attachments';
import { mailReadSource } from '$lib/server/db/mail-read';
import { ApiError } from '$lib/server/http/api';
import { MAX_OUTBOUND_ATTACHMENT_BYTES } from '$lib/server/outbound/gateway';
import { SAFE_INLINE_IMAGE_TYPES } from './html';
import { parseMailRead } from './mail-read';
import { classifyCleanupKey, cleanupKeyHasEntityScope } from './r2-cleanup';

// Keep verified raw reads within the inbound envelope budget. No response
// starts until the complete object, R2 version and current D1 row agree.
const MAX_RAW_BYTES = 25 * 1024 * 1024;

function invalid(): never {
  throw new ApiError(400, 'INVALID_MESSAGE_SCOPE', '邮件类型或下载范围无效。');
}

function unavailable(): never {
  throw new ApiError(503, 'EXPORT_STORAGE_UNAVAILABLE', '文件存储服务暂不可用。');
}

function missing(): never {
  throw new ApiError(404, 'EXPORT_NOT_FOUND', '找不到对应的文件。');
}

function mismatch(): never {
  throw new ApiError(409, 'EXPORT_INTEGRITY_FAILED', '文件完整性校验失败。');
}

function tooLarge(): never {
  throw new ApiError(413, 'EXPORT_TOO_LARGE', '文件超过可安全校验的大小限制。');
}

export function exportScope(id: string, params: URLSearchParams, raw: boolean) {
  const keys = [...params.keys()];
  const cid = !raw && keys.some((key) => key.startsWith('cid_'));
  const inline = !raw && params.get('inline') === '1';
  const inbound = isInboundMessageId(id);
  if (cid && (!inbound || !inline || keys.length !== 4 ||
      !['cid_session', 'cid_expires', 'cid_signature'].every((key) => params.has(key)))) invalid();
  const legacy = !keys.length || cid || (inline && keys.length === 1 && inbound);
  const scope = legacy && inbound
    ? new URLSearchParams({ entityKind: 'inbound', folder: 'inbox' })
    : params;
  const target = parseMailRead(id, scope, 'body');
  if (target.trash || target.entityKind === 'draft') invalid();
  if (raw && target.entityKind !== 'inbound') {
    if (legacy) missing();
    invalid();
  }
  return { target, legacy, inline, cid };
}

type Scope = ReturnType<typeof exportScope>;

function rawSnapshot(db: D1Database, owner: string, id: string, target: AttachmentTarget) {
  if (target.entityKind !== 'inbound') invalid();
  const { source, values } = mailReadSource(owner, id, target, 'raw');
  return db.prepare(`WITH mail AS (${source})
    SELECT m.id, m.created_at, m.revision, m.archived_at, m.body_object_id,
      m.raw_key AS r2_key, m.raw_size AS size, m.dedupe_key
    FROM mail m
    WHERE NOT EXISTS (SELECT 1 FROM email_messages x WHERE x.raw_key = m.raw_key AND x.id IS NOT m.id)
  `).bind(...values).first<{ id: string; r2_key: string; size: number; dedupe_key: string | null }>();
}

function toHex(bytes: Uint8Array) {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function base64(hex: string) {
  return btoa(String.fromCharCode(...hex.match(/../gu)!.map((pair) => parseInt(pair, 16))));
}

// The complete private key is part of the revision snapshot. Never send it
// to the client or logs. Only a complete digest token can pin the raw bytes.
function rawChecksum(dedupeKey: string | null, stored: string | null) {
  if (!dedupeKey || !/^sha256/iu.test(dedupeKey)) return stored;
  const digest = /^sha256:([A-Za-z0-9_-]{43}):to:[^\s]+$/u.exec(dedupeKey)?.[1];
  if (!digest) mismatch();
  const encoded = digest.replaceAll('-', '+').replaceAll('_', '/') + '=';
  const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  const expected = toHex(bytes);
  if (base64(expected) !== encoded || (stored !== null && expected !== stored)) mismatch();
  return expected;
}

function sameSnapshot<T extends object>(original: T, current: T | null) {
  return current && (Object.keys(original) as (keyof T)[]).every((key) => original[key] === current[key]);
}

async function storage<T>(load: () => Promise<T>) {
  try { return await load(); } catch { return unavailable(); }
}

export async function exportMailFile(
  env: CloudflareEnv, owner: string, id: string, scope: Scope, attachmentId?: string
) {
  const { target, legacy, inline, cid } = scope;
  const bucket = env.BUCKET;
  if (!bucket) unavailable();
  const snapshot = () => attachmentId === undefined
    ? rawSnapshot(env.DB, owner, id, target)
    : findOwnedAttachment(env.DB, owner, id, attachmentId, target);
  const row = await snapshot();
  if (!row) missing();
  const raw = 'dedupe_key' in row;
  const inbound = target.entityKind === 'inbound';
  const key = row.r2_key;
  const messageId = raw ? row.id : row.message_id;
  if (classifyCleanupKey(key) !== (raw ? 'raw' : 'attachment') ||
      !key.startsWith(inbound ? 'inbound/' : 'outbound/') ||
      !cleanupKeyHasEntityScope(key, messageId, row.id)) missing();

  const max = raw ? MAX_RAW_BYTES : inbound ? MAX_ATTACHMENT_INTEGRITY_BYTES : MAX_OUTBOUND_ATTACHMENT_BYTES;
  if (!Number.isSafeInteger(row.size) || row.size < (raw ? 1 : 0)) mismatch();
  if (row.size > max) tooLarge();
  const mime = raw ? 'message/rfc822' : row.content_type.trim().toLowerCase();
  const image = !raw && inline && inbound && Boolean(row.inline) && SAFE_INLINE_IMAGE_TYPES.has(mime);
  if (cid && !image) missing();
  if (!raw && row.sha256 === null && (!legacy || !inbound)) {
    throw new ApiError(409, 'ATTACHMENT_CHECKSUM_MISSING', '附件缺少完整性校验信息。');
  }

  const object = await storage(() => bucket.get(key));
  if (!object) throw new ApiError(404, raw ? 'RAW_OBJECT_NOT_FOUND' : 'ATTACHMENT_OBJECT_NOT_FOUND', '文件对象不存在。');
  if (object.key !== key || !object.version || object.size !== row.size) {
    throw new ApiError(409, raw ? 'RAW_SIZE_MISMATCH' : 'ATTACHMENT_SIZE_MISMATCH', '文件大小或版本不一致。');
  }
  const metadata = object.customMetadata;
  if ((metadata?.messageId !== undefined && metadata.messageId !== messageId) ||
      (metadata?.attachmentId !== undefined && (raw || metadata.attachmentId !== row.id))) mismatch();
  const stored = object.checksums?.sha256 ? toHex(new Uint8Array(object.checksums.sha256)) : null;
  const expected = raw ? rawChecksum(row.dedupe_key, stored) : row.sha256;
  if (!legacy && expected === null) throw new ApiError(409, 'RAW_CHECKSUM_MISSING', '原始邮件缺少完整性校验信息。');
  if (stored !== null && expected !== null && expected !== stored) mismatch();

  let verified;
  try {
    verified = await verifyAttachmentObject(object, row.size, expected ?? stored, max);
  } catch (error) {
    if (!(error instanceof AttachmentIntegrityError) || error.reason === 'storage_error') unavailable();
    if (raw) mismatch();
    if (error.reason === 'size_mismatch') throw new ApiError(409, 'ATTACHMENT_SIZE_MISMATCH', '附件大小校验失败。');
    throw new ApiError(409, 'ATTACHMENT_CHECKSUM_MISMATCH', '附件完整性校验失败。');
  }
  const current = await storage(() => bucket.head(key));
  if (!current || current.key !== key || current.version !== object.version || current.size !== row.size) mismatch();
  if (!sameSnapshot(row, await snapshot())) missing();

  if (verified.state === 'legacy') {
    console.warn(JSON.stringify({ event: raw ? 'raw_integrity_degraded' : 'attachment_integrity_degraded',
      reason: 'legacy_checksum_null' }));
  }
  const headers = new Headers({
    'content-type': raw || image ? mime : 'application/octet-stream',
    'content-disposition': sanitizeContentDisposition(raw ? `flaremail-${row.id}.eml` : row.filename, image ? 'inline' : 'attachment'),
    'content-length': String(row.size),
    'cache-control': 'private, no-store',
    'content-security-policy': "default-src 'none'; sandbox",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff'
  });
  if (verified.state === 'verified') headers.set('content-digest', `sha-256=:${base64(verified.sha256)}:`);
  return new Response(attachmentArrayBuffer(verified.bytes), { headers });
}
