import { Buffer } from 'node:buffer';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { parseAddressJson, parseAddressList } from '$lib/domain/mail';
import { utf8ByteLength } from '$lib/domain/utf8';
import { BODY_LIMITS, readBodyObject } from '$lib/server/body';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { currentSearchSession } from '$lib/server/db/active-search';
import { collectionObjectLimit, collectionRows, collectionTextLimit,
  type CollectionQuery, type CollectionRow, type CollectionTarget } from '$lib/server/db/collection-detail';
import { requireMailLabel } from '$lib/server/db/labels';
import { mailboxIdentityFilterExists } from '$lib/server/db/mail-identities';
import { ApiError } from '$lib/server/http/api';
import { cursorTimestamp, encodeMailboxCursor, parseMailboxQuery, verifyMailboxCursor } from './mailbox-query';
import { parseAddress, type WorkspaceContext } from './shared';

const now = () => Math.floor(Date.now() / 1000);
const identifier = /^[A-Za-z0-9:._-]{1,128}$/u;
const messageId = /^[A-Za-z0-9:._-]{1,256}$/u;

function invalid(): never {
  throw new ApiError(400, 'INVALID_COLLECTION_SELECTION', '邮件集合或选择凭证无效。');
}
function stale(): never {
  throw new ApiError(409, 'COLLECTION_SELECTION_STALE', '邮件或集合状态已改变，请刷新后重新选择。');
}
function denied(): never {
  throw new ApiError(401, 'AUTHENTICATION_REQUIRED', '请重新登录工作台。');
}
function incomplete(): never {
  throw new ApiError(409, 'BODY_INCOMPLETE', '无法提供完整的纯文本正文。');
}

function parse(params: URLSearchParams, detail: boolean): CollectionQuery {
  const allowed = new Set(['collection','label','identity',
    ...(detail ? ['folder','entityKind','id','addressId','domainId'] : ['cursor','limit'])]);
  for (const [key, value] of params) if (!allowed.delete(key) || !value) invalid();
  const section = params.get('collection');
  if (section !== 'archive' && section !== 'starred' && section !== 'label') invalid();
  const page = new URLSearchParams({ folder: section });
  for (const key of ['label','identity','cursor','limit']) if (params.has(key)) page.set(key, params.get(key)!);
  const query = parseMailboxQuery(page);
  if (query.limit > 40 || (params.has('limit') && params.get('limit') !== String(query.limit))) invalid();
  return { ...query, section };
}

function target(query: CollectionQuery, params: URLSearchParams): CollectionTarget {
  const entityKind = params.get('entityKind');
  const folder = params.get('folder');
  const id = params.get('id');
  const addressId = params.get('addressId');
  const domainId = params.get('domainId');
  if (!id || !messageId.test(id) || !addressId || !identifier.test(addressId) || !domainId || !identifier.test(domainId)
    || (entityKind !== 'inbound' && entityKind !== 'message' && entityKind !== 'draft')
    || (folder !== 'inbox' && folder !== 'sent' && folder !== 'drafts')
    || (entityKind === 'inbound' && (folder !== 'inbox' || !/^email:.+/u.test(id)))
    || /^email:/iu.test(entityKind === 'inbound' ? id.slice(6) : id)
    || (entityKind === 'draft') !== (folder === 'drafts') || (folder === 'drafts' && query.section === 'archive')) invalid();
  return { entityKind, id, folder, addressId, domainId };
}

function scope(query: CollectionQuery) {
  return { collection: query.section, labelId: query.labelId ?? null, identityFilter: query.identityFilter ?? null };
}

async function signer(env: CloudflareEnv, workspace: WorkspaceContext, query: CollectionQuery) {
  const secret = env.SEARCH_PROOF_SIGNING_KEY;
  if (typeof secret !== 'string' || !/^[a-f0-9]{64}$/u.test(secret) || /^(..)(?:\1){31}$/u.test(secret)
    || !await env.DB.prepare("SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version IN (46,47,48,49,50,51,52,53,54,55,56)").first()) {
    throw new ApiError(503, 'COLLECTION_PROOF_UNAVAILABLE', '当前版本暂不支持集合详情。', undefined, undefined, false);
  }
  const session = await currentSearchSession(env.DB, workspace.id);
  if (!session?.token_hash || session.user_id !== workspace.userId) denied();
  const until = Math.floor(Date.parse(session.expires_at) / 1000);
  if (!Number.isSafeInteger(until) || until <= now()) denied();
  // Separate the collection key from active search, including its cursor.
  const key = createHmac('sha256', Buffer.from(secret,'hex')).update(JSON.stringify([
    'flaremail-collection-session-v1',workspace.userId,workspace.id,session.token_hash,session.expires_at,
    workspace.authMethod ?? 'local',workspace.principalId ?? null
  ])).digest();
  const sign = (purpose: string, value: unknown) => createHmac('sha256', key)
    .update(JSON.stringify(['flaremail-collection-v1',purpose,value])).digest('base64url');
  return {
    session, expiresAt: Math.min(until, now() + 300),
    cursor: { userId: workspace.userId, sessionId: workspace.id, tokenHash: sign('cursor',null) },
    revision(row: CollectionRow) {
      const { selectedBody: _, ...fields } = row;
      return sign('revision', Object.entries(fields).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0));
    },
    proof(t: CollectionTarget, revision: string, expiresAt: number) {
      const mac = sign('proof', [scope(query),t.entityKind,t.id,t.folder,t.addressId,t.domainId,revision,expiresAt]);
      return `cp1.${expiresAt}.${revision}.${mac}`;
    }
  };
}

function summary(row: CollectionRow, ownerUserId: string, revision: string, expiresAt: number) {
  const { id, entityKind, folder, archivedAt, addressId, domainId, addressEmail, labelName, subject, sentAt, deliveryStatus } = row;
  if (!messageId.test(id) || !identifier.test(addressId) || !identifier.test(domainId)) stale();
  cursorTimestamp(sentAt);
  return { status: 'active' as const, id, entityKind, folder, archivedAt, ownerUserId, addressId, domainId, addressEmail, labelName, subject,
    sentAt, read: Boolean(row.isRead), starred: Boolean(row.starred), deliveryStatus, revision, expiresAt };
}

export async function collectionPage(env: CloudflareEnv, workspace: WorkspaceContext, params: URLSearchParams) {
  const query = parse(params, false);
  const auth = await signer(env, workspace, query);
  verifyMailboxCursor(query, auth.cursor);
  if (query.labelId) await requireMailLabel(env.DB, workspace.userId, query.labelId);
  if (query.identityFilter && !await mailboxIdentityFilterExists(env.DB, workspace.userId, query.identityFilter)) {
    throw new ApiError(404, 'MAIL_IDENTITY_NOT_FOUND', '所选邮件身份不可用。');
  }
  const { results } = await collectionRows(env.DB, auth.session, workspace, query);
  const messages = results.slice(0,query.limit).map(row => {
    const revision = auth.revision(row);
    return { ...summary(row, workspace.userId, revision, auth.expiresAt), proof: auth.proof(row,revision,auth.expiresAt) };
  });
  const last = messages.at(-1);
  const nextCursor = last && results.length > query.limit ? encodeMailboxCursor({ ...query, timestamp: last.sentAt,
    entityKind: last.entityKind, id: last.id }, auth.cursor) : null;
  if (auth.expiresAt <= now()) stale();
  return { version: 1, ...scope(query), limit: query.limit, messages, nextCursor, hasMore: nextCursor !== null };
}

export function canonicalCoordinates(row: CollectionRow) {
  if (row.bodyId === null) return null;
  const segment = row.entityId.replace(/[^A-Za-z0-9_-]/gu, '_').slice(0,128);
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(row.bodyId) || !row.objectDigest || !/^[a-f0-9]{64}$/u.test(row.objectDigest)
    || !row.objectSize || row.objectSize < 0 || !Number.isSafeInteger(row.objectSize)
    || row.objectKey !== `body/v1/${row.objectKind}/${segment}/${row.bodyId}-${row.objectDigest}.json`) stale();
  if (row.objectSize > collectionObjectLimit) incomplete();
  return { key: row.objectKey,size: row.objectSize,sha: row.objectDigest };
}

export async function plainText(env: CloudflareEnv, row: CollectionRow,inspect?: (object:R2Object)=>void) {
  let body = row.selectedBody;
  let hasHtml = Boolean(row.hasHtml);
  const object = canonicalCoordinates(row);
  if (object) {
    if (!env.BUCKET) throw new ApiError(503, 'BODY_STORAGE_UNAVAILABLE', '正文存储服务暂不可用。');
    const canonical = await readBodyObject(env.BUCKET, object.key, object.size, object.sha,inspect).catch(stale);
    if (utf8ByteLength(canonical.textBody) !== row.textBytes || utf8ByteLength(canonical.htmlBody) !== row.htmlBytes) stale();
    body = canonical.textBody;
    hasHtml = canonical.htmlBody.length > 0;
  } else if (row.entityKind === 'inbound' && (!row.inlineSource || typeof body !== 'string'
    || utf8ByteLength(body) >= BODY_LIMITS.projectionTextBytes - 3)) incomplete();
  if (typeof body !== 'string' || utf8ByteLength(body) > collectionTextLimit || (hasHtml && !body.trim())) incomplete();
  return body;
}

export async function collectionDetail(env: CloudflareEnv, workspace: WorkspaceContext, params: URLSearchParams, proof: string | null) {
  const query = parse(params, true);
  const selected = target(query, params);
  const match = proof && /^cp1\.([1-9]\d{9})\.([A-Za-z0-9_-]{43})\.[A-Za-z0-9_-]{43}$/u.exec(proof);
  if (!match || !proof) invalid();
  const expiresAt = Number(match[1]);
  const revision = match[2]!;
  const auth = await signer(env, workspace, query);
  if (!timingSafeEqual(Buffer.from(proof), Buffer.from(auth.proof(selected,revision,expiresAt)))) invalid();
  if (expiresAt <= now() || expiresAt > auth.expiresAt) stale();

  const current = async (text: boolean) => {
    const { results } = await collectionRows(env.DB, auth.session, workspace, query, selected, text);
    const row = results[0];
    if (results.length !== 1 || !row || auth.revision(row) !== revision || expiresAt <= now()) stale();
    return row;
  };
  const row = await current(true);
  const body = await plainText(env,row);
  // No await between this combined session + membership check and response.
  await current(false);
  const to = parseAddressJson(row.toJson);
  const cc = parseAddressJson(row.ccJson);
  return { version: 1, ...scope(query), ...summary(row,workspace.userId,revision,expiresAt),
    from: row.senderName === null ? parseAddress(row.sender) : { name: row.senderName, email: row.sender },
    to: to.length ? to : parseAddressList(row.recipient), cc: cc.length ? cc : parseAddressList(row.cc),
    replyTo: parseAddressJson(row.replyJson), body, bodyState: body.length ? 'text' : 'empty' };
}
