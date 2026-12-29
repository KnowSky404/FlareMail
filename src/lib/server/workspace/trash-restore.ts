import { createHash } from 'node:crypto';
import { draftGuardFailed as changeGuardFailed } from '$lib/server/db/drafts';
import { hasRestoreStorage, commitRestore, confirmation, selection, selections, type Actor, type Selection, type Target } from '$lib/server/db/trash-restore';
import { ApiError } from '$lib/server/http/api';
import { decodeListCursor, encodeListCursor } from './list-cursor';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const hash = /^[0-9a-f]{64}$/u;

export function invalid(): never {
  throw new ApiError(400, 'TRASH_RESTORE_INVALID', '回收站操作参数无效。');
}
function conflict(): never {
  throw new ApiError(409, 'TRASH_RESTORE_CONFLICT', '回收站项目、身份或操作已变更，请重新检查。');
}
function unknown(): never {
  throw new ApiError(503, 'TRASH_RESTORE_UNKNOWN', '无法确认恢复结果，请只查询原操作。', undefined, undefined, false);
}

export async function requireRestoreSchema(db: D1Database) {
  if (!await db.prepare("SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version IN (46,47,48,49,50,51,52,53,54,55,56)").first() || !await hasRestoreStorage(db)) {
    throw new ApiError(503, 'TRASH_RESTORE_UNAVAILABLE', '当前版本暂不支持此恢复操作。', undefined, undefined, false);
  }
}

export function target(query: URLSearchParams): Target {
  const entityKind = query.get('entityKind');
  const id = query.get('id');
  if (query.size !== 3 || query.get('folder') !== 'trash' || !id || id.length > 256 ||
    (entityKind !== 'message' && entityKind !== 'draft' && entityKind !== 'inbound') ||
    (entityKind === 'inbound' && !id.startsWith('email:'))) invalid();
  const raw = entityKind === 'inbound' ? id.slice(6) : id;
  if (!/^[a-zA-Z0-9:_-]+$/u.test(raw) || /^email:/iu.test(raw)) invalid();
  return { entityKind, id };
}

function item({ snapshot, ...fields }: Selection) {
  return { ...fields, revision: sha(snapshot), originalFolder: fields.archivedAt === null ? fields.folder : 'archive' };
}

export async function restoreList(db: D1Database, user: Actor, query: URLSearchParams) {
  if (query.size !== (query.has('cursor') ? 2 : 1) || !/^([1-9]|[1-3][0-9]|40)$/u.test(query.get('limit') ?? '')) invalid();
  const limit = Number(query.get('limit'));
  const cursor = decodeListCursor(query.get('cursor'), 'trash', user.userId, 'restore-v1');
  const { results } = await selections(db, user, limit, cursor);
  const items = results.slice(0, limit).map(item);
  const last = items.at(-1);
  const nextCursor = results.length > limit && last ? encodeListCursor({
    scope: 'trash', owner: user.userId, context: 'restore-v1', id: last.id, timestamp: last.deletedAt,
    kind: last.entityKind === 'message' ? 'workspace' : last.entityKind
  }) : null;
  return { version: 1, items, nextCursor };
}

export async function restoreDetail(db: D1Database, user: Actor, t: Target, revision: string) {
  if (!hash.test(revision)) invalid();
  const row = await selection(db, user, t);
  if (!row || sha(row.snapshot) !== revision) conflict();
  return { version: 1, item: item(row) };
}

function expiry(operation: string) {
  if (!/^\d{10}\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(operation)) invalid();
  const issued = Number(operation.slice(0, 10));
  const now = Math.floor(Date.now() / 1000);
  if (issued > now + 60) invalid();
  if (issued + 86400 <= now) throw new ApiError(410, 'TRASH_RESTORE_EXPIRED', '恢复回执已过期。');
  return issued + 86400;
}

async function proof(db: D1Database, user: Actor, t: Target, operation: string, digest: string) {
  const row = await confirmation(db, user, t, operation).catch(unknown);
  if (!row) return null;
  if (row.requestSha256 !== digest) conflict();
  return { version: 1, outcome: 'committed', ownerUserId: user.userId, entityKind: t.entityKind, id: t.id, ...row };
}

export async function lookupRestore(db: D1Database, user: Actor, t: Target, operation: string, digest: string) {
  expiry(operation);
  if (!hash.test(digest)) invalid();
  const receipt = await proof(db, user, t, operation, digest);
  if (!receipt) throw new ApiError(404, 'TRASH_RESTORE_UNCONFIRMED', '未查到可确认的恢复回执。');
  return receipt;
}

// Three flat strings. Counting separators outside strings rejects duplicate
// keys, including escaped aliases, before JSON.parse can discard them.
function parse(bytes: Uint8Array) {
  let quoted = false, keys = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (quoted && bytes[i] === 92) i++;
    else if (bytes[i] === 34) quoted = !quoted;
    else if (!quoted && bytes[i] === 58) keys++;
  }
  let input: { operationId: string; ownerUserId: string; revision: string };
  try { input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { invalid(); }
  if (keys !== 3 || !input || Object.keys(input).length !== 3 || typeof input.operationId !== 'string'
    || typeof input.ownerUserId !== 'string' || typeof input.revision !== 'string' || !hash.test(input.revision)) invalid();
  return input;
}

export async function restore(db: D1Database, user: Actor, t: Target, bytes: Uint8Array) {
  const { operationId, ownerUserId, revision } = parse(bytes);
  if (ownerUserId !== user.userId) invalid();
  const expires = expiry(operationId);
  const digest = sha(JSON.stringify(['trash-restore-v1', operationId, ownerUserId, t.entityKind, t.id, revision]));
  const lookup = () => proof(db, user, t, operationId, digest);
  const prior = await lookup();
  if (prior) return prior;
  const row = await selection(db, user, t);
  if (!row || sha(row.snapshot) !== revision) return await lookup() ?? conflict();
  try {
    await commitRestore(db, user, row, operationId, digest, expires);
  } catch (error) {
    // A concurrent identical operation or lost acknowledgement can be
    // confirmed only by the exact durable receipt. Never retry the mutation.
    return await lookup() ?? (changeGuardFailed(error) ? conflict() : unknown());
  }
  return await lookup() ?? unknown();
}
