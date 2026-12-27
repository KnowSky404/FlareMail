import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { sanitizeContentDisposition, sanitizeFilename } from '$lib/domain/mail';
import { utf8ByteLength } from '$lib/domain/utf8';
import { MAX_ATTACHMENT_INTEGRITY_BYTES } from '$lib/server/attachment-integrity';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { findOwnedAttachment } from '$lib/server/db/attachments';
import { ApiError } from '$lib/server/http/api';
import { MAX_OUTBOUND_ATTACHMENT_BYTES } from '$lib/server/outbound/gateway';
import { inboxRevision, inboxScope } from './inbox-attachment';
import { parseMailRead } from './mail-read';
import { classifyCleanupKey, cleanupKeyHasEntityScope } from './r2-cleanup';

export type FileRow = NonNullable<Awaited<ReturnType<typeof findOwnedAttachment>>>;
const digestPattern = /^[0-9a-f]{64}$/u;

function invalid(): never {
  throw new ApiError(400, 'INVALID_ATTACHMENT_SCOPE', '附件导出范围或版本参数无效。');
}
function missing(): never {
  throw new ApiError(404, 'EXPORT_NOT_FOUND', '找不到对应的文件。');
}
function mismatch(): never {
  throw new ApiError(409, 'ATTACHMENT_EXPORT_CONFLICT', '附件版本已更改或无法验证，请重新检查。');
}
function unavailable(): never {
  throw new ApiError(503, 'EXPORT_STORAGE_UNAVAILABLE', '文件存储服务暂不可用。');
}

export function checkRow(row: FileRow) {
  const inbound = row.relation_type === 'inbound';
  if (classifyCleanupKey(row.r2_key) !== 'attachment' || !row.r2_key.startsWith(inbound ? 'inbound/' : 'outbound/') ||
      !cleanupKeyHasEntityScope(row.r2_key, row.message_id, row.id)) missing();
  if (!Number.isSafeInteger(row.size) || row.size < 0) mismatch();
  if (row.size > (inbound ? MAX_ATTACHMENT_INTEGRITY_BYTES : MAX_OUTBOUND_ATTACHMENT_BYTES)) {
    throw new ApiError(413, 'EXPORT_TOO_LARGE', '文件超过可安全校验的大小限制。');
  }
  if (!row.sha256 || !digestPattern.test(row.sha256) ||
      !row.created_at.trim() || !row.updated_at.trim() || !row.mail_created.trim() ||
      (row.revision === null ? !inbound : !row.revision.trim()) ||
      row.filename !== sanitizeFilename(row.filename) || utf8ByteLength(row.filename) > 255 ||
      /[\u202a-\u202e\u2066-\u2069\uD800-\uDFFF]/u.test(row.filename) ||
      !sanitizeContentDisposition(row.filename).endsWith("filename*=UTF-8''" + encodeURIComponent(row.filename)) ||
      row.content_type.length > 127 || !/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/u.test(row.content_type) ||
      row.inline !== (row.disposition === 'inline' ? 1 : 0) ||
      (row.content_id !== null && (utf8ByteLength(row.content_id) > 1024 || /[\x00-\x1f\x7f]/u.test(row.content_id)))) mismatch();
  return row.sha256;
}

export function objectVersion(row: FileRow, object: R2Object) {
  const metadata = object.customMetadata;
  const native = object.checksums?.sha256;
  if (object.key !== row.r2_key || object.size !== row.size || !object.version?.trim() ||
      (native && Buffer.from(native).toString('hex') !== row.sha256) ||
      (metadata?.messageId !== undefined && metadata.messageId !== row.message_id) ||
      (metadata?.attachmentId !== undefined && metadata.attachmentId !== row.id) ||
      (metadata?.sha256 !== undefined && metadata.sha256 !== row.sha256) ||
      (object.httpMetadata?.contentType !== undefined && object.httpMetadata.contentType !== row.content_type)) mismatch();
  return object.version;
}

// Fixed field order. Private object keys and versions never leave the Worker.
// This is a selection validator, never authority to bypass the current session.
function revision(owner: string, id: string, row: FileRow, version: string, selection: string | null) {
  const fields = ['attachment-export-v2', owner, id, row.relation_type, row.folder, row.message_id,
    row.mail_created, row.revision, row.archived_at, row.body_object_id, row.id, row.created_at, row.updated_at,
    row.state, row.filename, row.content_type, row.size, row.inline, row.disposition, row.content_id,
    row.sha256, row.r2_key, version];
  if (selection) return 'v3.' + createHash('sha256').update(JSON.stringify(['inbox-export-v3', selection, fields])).digest('hex');
  return 'v2.' + createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

export async function readVerified(object: R2ObjectBody, size: number, sha256: string) {
  const reader = object.body.getReader();
  const bytes = new Uint8Array(size);
  const hash = createHash('sha256');
  let offset = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value.byteLength || value.byteLength > size - offset) mismatch();
      bytes.set(value, offset);
      hash.update(value);
      offset += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof ApiError) throw error;
    unavailable();
  } finally {
    reader.releaseLock();
  }
  if (offset !== size || hash.digest('hex') !== sha256) mismatch();
  return bytes;
}

// Do not construct a Response from a large BufferSource (a second full copy).
// Workers needs a known-length stream to send the verified Content-Length.
function verifiedBody(bytes: Uint8Array) {
  if (!bytes.length) return new Uint8Array(0);
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const end = Math.min(offset + 64 * 1024, bytes.length);
      if (end > offset) controller.enqueue(bytes.subarray(offset, end));
      offset = end;
      if (offset === bytes.length) controller.close();
    }
  });
  if (typeof FixedLengthStream === 'undefined') return stream;
  const fixed = new FixedLengthStream(bytes.length);
  // pipeTo propagates errors to the readable side, including client cancellation.
  void stream.pipeTo(fixed.writable).catch(() => {});
  return fixed.readable;
}

export async function attachmentExport(env: CloudflareEnv, owner: string, id: string,
  attachmentId: string, query: URLSearchParams, headers: Headers, inbox?: { sessionId: string }) {
  const selection = headers.get('x-inbox-revision');
  if (inbox) {
    if (!inbox.sessionId || !selection || !/^i3\.[a-f0-9]{64}$/u.test(selection)) invalid();
  } else if (selection !== null) invalid();
  const mode = query.get('mode');
  const pin = headers.get('x-attachment-revision');
  const digest = headers.get('x-attachment-sha256');
  if (query.size !== 3 || !query.has('entityKind') || !query.has('folder') ||
      !/^[A-Za-z0-9:._-]{1,256}$/u.test(attachmentId) || headers.has('range') || headers.has('if-range')) invalid();
  const revisionPattern = inbox ? /^v3\.[a-f0-9]{64}$/u : /^v2\.[a-f0-9]{64}$/u;
  if (mode === 'metadata') {
    if (pin !== null || digest !== null) invalid();
  } else if (mode !== 'download' || !pin || !revisionPattern.test(pin) || !digest || !digestPattern.test(digest)) invalid();
  const params = new URLSearchParams(query);
  params.delete('mode');
  const target = parseMailRead(id, params, 'body');
  if (target.entityKind === 'draft' || target.trash || !target.folder) invalid();
  if (inbox && target.entityKind !== 'inbound') invalid();
  const bucket = env.BUCKET;
  if (!bucket) unavailable();
  const snapshot = () => findOwnedAttachment(env.DB, owner, id, attachmentId, target, { requireCurrentOwner: true, inbox });
  const row = await snapshot();
  if (!row) missing();
  const validateSelection = (file: FileRow) => {
    if (!inbox) return null;
    const scope = inboxScope(owner, id, file);
    if (inboxRevision(scope, file) !== selection) mismatch();
    return scope;
  };
  const scope = validateSelection(row);
  const sha256 = checkRow(row);
  if (digest !== null && digest !== sha256) mismatch();
  const head = async () => {
    const info = await bucket.head(row.r2_key).catch(unavailable);
    if (!info) missing();
    return objectVersion(row, info);
  };
  const version = await head();
  const exportRevision = revision(owner, id, row, version, selection);
  const recheck = async () => {
    const current = await snapshot();
    if (!current) missing();
    validateSelection(current);
    checkRow(current);
    if (revision(owner, id, current, version, selection) !== exportRevision) mismatch();
  };
  if (mode === 'metadata') {
    await recheck();
    return { version: inbox ? 3 : 2, ...(scope ? { inboxScope: scope, inboxRevision: selection } : {}),
      ownerUserId: owner, id, entityKind: target.entityKind, folder: row.folder,
      attachmentId, filename: row.filename, contentType: row.content_type, size: row.size,
      inline: Boolean(row.inline), contentId: row.content_id, disposition: row.disposition,
      state: row.state, sha256, exportRevision };
  }
  if (pin !== exportRevision) mismatch();
  if (inbox) await recheck();
  const object = await bucket.get(row.r2_key).catch(unavailable);
  if (!object) missing();
  try {
    if (objectVersion(row, object) !== version) mismatch();
  } catch (error) {
    await object.body.cancel().catch(() => {});
    throw error;
  }
  const bytes = await readVerified(object, row.size, sha256);
  if (await head() !== version) mismatch();
  await recheck();
  return verifiedDownload(bytes, row.filename, sha256, exportRevision, selection);
}

export function verifiedDownload(bytes: Uint8Array, filename: string, sha256: string,
  exportRevision: string, selection: string | null = null) {
  return new Response(verifiedBody(bytes), { headers: {
    ...(selection ? { 'x-inbox-revision': selection } : {}),
    'x-attachment-revision': exportRevision,
    'content-digest': 'sha-256=:' + Buffer.from(sha256, 'hex').toString('base64') + ':',
    'content-type': 'application/octet-stream',
    'content-length': String(bytes.length),
    'content-disposition': sanitizeContentDisposition(filename),
    'cache-control': 'private, no-store',
    'content-security-policy': "default-src 'none'; sandbox",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff'
  } });
}
