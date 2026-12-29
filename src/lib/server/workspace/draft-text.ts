import { requireUnreservedDraft } from './draft-reservation';
import { createHash } from 'node:crypto';
import { MAIL_LIMITS } from '$lib/domain/mail';
import { utf8ByteLength } from '$lib/domain/utf8';
import { prepareBodyObject, projectBody, readBodyObject } from '$lib/server/body';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { draftGuardFailed } from '$lib/server/db/drafts';
import {
  reserveTextBody, snapshotValues, textCommit, textOperation, textSnapshot,
  type TextReceipt, type TextSnapshot
} from '$lib/server/db/draft-text';
import { ApiError } from '$lib/server/http/api';
import { draftReceipt, nextDraftTime } from './draft-version';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const revision = (row: TextSnapshot) => sha(JSON.stringify(snapshotValues(row)));
const hash = /^[0-9a-f]{64}$/u;
const day = 86400;
export const textRequestLimit = MAIL_LIMITS.body + 32 * 1024;

function invalid(): never {
  throw new ApiError(400, 'DRAFT_TEXT_INVALID', '草稿文本或操作参数无效。');
}
function conflict(): never {
  throw new ApiError(409, 'DRAFT_TEXT_CONFLICT', '草稿版本、发件身份或操作标识已变更，请重新检查。');
}
function unknown(): never {
  throw new ApiError(503, 'DRAFT_OPERATION_UNKNOWN', '无法确认操作结果，请只查询原操作。', undefined, undefined, false);
}
function expiry(operation: string) {
  if (!/^\d{10}\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(operation)) invalid();
  const issued = Number(operation.slice(0, 10));
  const now = Math.floor(Date.now() / 1000);
  if (issued > now + 60) invalid();
  if (issued + day <= now) throw new ApiError(410, 'DRAFT_OPERATION_EXPIRED', '操作回执已过期。');
  return issued + day;
}

export async function requireTextSchema(db: D1Database) {
  const row = await db.prepare("SELECT schema_version FROM workspace_schema_metadata WHERE schema_name = 'flaremail'")
    .first<{ schema_version: number }>();
  if (row?.schema_version !== 45 && row?.schema_version !== 46 && row?.schema_version !== 47 && row?.schema_version !== 48 && row?.schema_version !== 49 && row?.schema_version !== 50 && row?.schema_version !== 51 && row?.schema_version !== 52 && row?.schema_version !== 53 && row?.schema_version !== 54 && row?.schema_version !== 55 && row?.schema_version !== 56) {
    throw new ApiError(503, 'DRAFT_TEXT_UNAVAILABLE', '当前版本暂不支持草稿文本编辑。', undefined, undefined, false);
  }
}

async function load(env: CloudflareEnv, owner: string, id: string) {
  const row = await textSnapshot(env.DB, owner, id);
  if (!row) throw new ApiError(404, 'DRAFT_TEXT_NOT_FOUND', '没有可编辑的纯文本草稿。');
  let body = row.body;
  if (row.body_object_id !== null) {
    if (!env.BUCKET || !/^[a-zA-Z0-9_-]{1,128}$/u.test(row.body_object_id) || !row.sha256 || !row.r2_key || !row.size_bytes ||
      row.size_bytes > textRequestLimit || !hash.test(row.sha256) ||
      row.r2_key !== `body/v1/draft/${id.replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 128)}/${row.body_object_id}-${row.sha256}.json`) conflict();
    const object = await readBodyObject(env.BUCKET, row.r2_key, row.size_bytes, row.sha256).catch(conflict);
    if (object.htmlBody !== '') conflict();
    body = object.textBody;
    const current = await textSnapshot(env.DB, owner, id);
    if (!current || revision(current) !== revision(row)) conflict();
  }
  return { row, body };
}

export async function readDraftText(env: CloudflareEnv, owner: string, id: string) {
  const { row, body } = await load(env, owner, id);
  return { subject: row.subject, body, receipt: draftReceipt(owner, row), editRevision: revision(row) };
}

type Edit = {
  operationId: string; ownerUserId: string; expectedUpdatedAt: string; bodyRevision: string | null;
  attachmentRevision: number; editRevision: string; subject: string; body: string;
};

function parse(bytes: Uint8Array): Edit {
  // This wire format is flat. Count key separators outside strings so duplicate
  // fields (including escaped names) cannot disappear in JSON.parse.
  let quoted = false, keys = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (quoted && bytes[i] === 92) i++;
    else if (bytes[i] === 34) quoted = !quoted;
    else if (!quoted && bytes[i] === 58 && ++keys > 8) invalid();
  }
  let input: Edit;
  try { input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { invalid(); }
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 8
    || typeof input.operationId !== 'string' || typeof input.ownerUserId !== 'string'
    || typeof input.expectedUpdatedAt !== 'string' || !input.expectedUpdatedAt || input.expectedUpdatedAt.length > 64
    || (input.bodyRevision !== null && (typeof input.bodyRevision !== 'string' || !input.bodyRevision || input.bodyRevision.length > 256))
    || !Number.isSafeInteger(input.attachmentRevision) || input.attachmentRevision < 0
    || typeof input.editRevision !== 'string' || !hash.test(input.editRevision)
    || typeof input.subject !== 'string' || typeof input.body !== 'string'
    || /[\r\n\0\uD800-\uDFFF]/u.test(input.subject) || /[\0\uD800-\uDFFF]/u.test(input.body)
    || utf8ByteLength(input.subject) > MAIL_LIMITS.subject || utf8ByteLength(input.body) > MAIL_LIMITS.body) invalid();
  return input;
}

function proof(row: TextReceipt, digest: string) {
  if (row.request_sha256 !== digest) conflict();
  return {
    version: 1, outcome: 'committed', operationId: row.operation_id, ownerUserId: row.owner_user_id,
    entityKind: 'draft', folder: 'drafts', id: row.draft_id, updatedAt: row.updated_at,
    bodyRevision: row.body_object_id, attachmentRevision: row.attachment_revision, expiresAt: row.expires_at
  } as const;
}

export async function lookupDraftText(db: D1Database, owner: string, id: string, operation: string, digest: string) {
  expiry(operation);
  if (!hash.test(digest)) invalid();
  const receipt = await textOperation(db, owner, id, operation).first<TextReceipt>();
  if (!receipt) throw new ApiError(404, 'DRAFT_OPERATION_UNCONFIRMED', '未查到可确认的操作回执。');
  return proof(receipt, digest);
}

export async function patchDraftText(env: CloudflareEnv, owner: string, id: string, bytes: Uint8Array) {
  const edit = parse(bytes);
  if (edit.ownerUserId !== owner) invalid();
  const db = env.DB;
  const operation = edit.operationId;
  const expires = expiry(operation);
  const digest = sha(bytes);
  const prior = () => textOperation(db, owner, id, operation).first<TextReceipt>();
  const replay = await prior();
  if (replay) return proof(replay, digest);

  try {
    await requireUnreservedDraft(db,owner,id);
    return await commit(env, owner, id, edit, expires, digest);
  } catch (error) {
    // A duplicate can finish during an R2 read, reservation or final CAS.
    if (!(error instanceof ApiError) || (error.status !== 409 && error.status !== 404)) throw error;
    const winner = await prior().catch(unknown);
    if (winner) return proof(winner, digest);
    throw error;
  }
}

async function commit(env: CloudflareEnv, owner: string, id: string, edit: Edit, expires: number, digest: string) {
  const db = env.DB;
  const operation = edit.operationId;
  const { row, body } = await load(env, owner, id);
  if (edit.expectedUpdatedAt !== row.updated_at || edit.attachmentRevision !== row.attachment_revision ||
    edit.bodyRevision !== row.body_object_id || edit.editRevision !== revision(row)) conflict();
  if (edit.subject === row.subject && edit.body === body) {
    throw new ApiError(409, 'DRAFT_TEXT_UNCHANGED', '主题和正文没有变化。');
  }
  if (!Number.isFinite(Date.parse(row.updated_at))) conflict();
  const updated = nextDraftTime(row.updated_at);
  const cleanup = new Date(Date.now() + day * 1000).toISOString();
  const changed = edit.body !== body;
  const staged = changed ? await prepareBodyObject('draft', id, edit.body) : null;
  if (staged) {
    if (!env.BUCKET) unknown();
    const result = await reserveTextBody(db, row, staged, updated, cleanup, expires, operation).catch(unknown);
    if (!result?.success || !result.meta) unknown();
    if (result.meta.changes !== 1) conflict();
    const uploaded = await env.BUCKET.put(staged.key, staged.bytes, {
      onlyIf: { etagDoesNotMatch: '*' }, sha256: staged.sha256,
      httpMetadata: { contentType: 'application/json; charset=utf-8' }
    }).catch(unknown);
    if (!uploaded || uploaded.size !== staged.sizeBytes) unknown();
  }
  const receipt: TextReceipt = {
    owner_user_id: owner, draft_id: id, operation_id: operation, request_sha256: digest,
    updated_at: updated, attachment_revision: row.attachment_revision, expires_at: expires,
    body_object_id: changed ? staged?.id ?? null : row.body_object_id
  };
  const projection = staged ? projectBody(edit.body).textBody : changed ? edit.body : row.body;
  const batch = textCommit(db, row, receipt, edit.subject, projection, staged, cleanup);
  let results;
  try { results = await db.batch<TextReceipt>(batch); }
  catch (error) {
    // Only the explicit rollback guard proves this attempt did not commit.
    // Never remove staged bytes or automatically resubmit after a transport error.
    if (!draftGuardFailed(error)) unknown();
    conflict();
  }
  if (!Array.isArray(results)) unknown();
  const committed = results.at(-1)?.results?.[0];
  if (results.length !== batch.length || results.some(r => !r?.success) || !committed ||
    (Object.keys(receipt) as (keyof TextReceipt)[]).some(key => receipt[key] !== committed[key])) unknown();
  return proof(committed, digest);
}
