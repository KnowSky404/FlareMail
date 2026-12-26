import { Buffer } from 'node:buffer';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { MailboxEntityKind } from '$lib/domain/mail';
import { utf8ByteLength } from '$lib/domain/utf8';
import { BODY_LIMITS, readBodyObject } from '$lib/server/body';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { activeSearchRows, currentSearchSession, type ActiveSearch, type ResultRow, type SearchTarget } from '$lib/server/db/active-search';
import { mailboxIdentityFilterExists } from '$lib/server/db/mail-identities';
import { ApiError } from '$lib/server/http/api';
import { buildFtsSearchPlan } from '$lib/server/search/fts';
import { cursorTimestamp, encodeMailboxCursor, parseMailboxQuery, verifyMailboxCursor } from './mailbox-query';
import type { WorkspaceContext } from './shared';

const lifetime = 300;
const identifier = /^[A-Za-z0-9:._-]{1,128}$/u;
const messageId = /^[A-Za-z0-9:._-]{1,256}$/u;
const now = () => Math.floor(Date.now() / 1000);

function invalid(): never {
  throw new ApiError(400, 'INVALID_ACTIVE_SEARCH', '搜索条件或结果凭证无效。');
}
function stale(): never {
  throw new ApiError(409, 'SEARCH_RESULT_STALE', '搜索结果已过期或不再匹配，请重新搜索。');
}
function denied(): never {
  throw new ApiError(401, 'AUTHENTICATION_REQUIRED', '请重新登录工作台。');
}

function parse(params: URLSearchParams, body: boolean): ActiveSearch {
  const allowed = new Set(['folder', 'query', 'filter', 'category', 'identity', 'status',
    ...(body ? ['id', 'entityKind', 'domainId', 'addressId'] : ['cursor', 'limit'])]);
  for (const [key, value] of params) {
    if (!allowed.delete(key) || !value || /[\x00-\x1f\x7f\uFFFD]/u.test(value)) invalid();
  }
  const query = parseMailboxQuery(params);
  const folder = query.folder;
  const search = query.search;
  if (folder !== params.get('folder') || (folder !== 'sent' && folder !== 'inbox' && folder !== 'drafts') ||
      !search || query.query !== params.get('query') || search.filters.is.some(f => f === 'trash' || f === 'archived') ||
      (params.has('category') && query.category !== params.get('category')) ||
      (params.has('limit') && params.get('limit') !== String(query.limit)) ||
      !buildFtsSearchPlan(search).hitFields.length) invalid();
  return { ...query, folder, search };
}

function kinds(folder: string): MailboxEntityKind[] {
  return folder === 'inbox' ? ['message', 'inbound'] : folder === 'sent' ? ['message'] : ['draft'];
}

function scope(query: ActiveSearch) {
  return { folder: query.folder, query: query.query, filter: query.filter, category: query.category,
    identityFilter: query.identityFilter, deliveryStatus: query.deliveryStatus };
}

function target(query: ActiveSearch, params: URLSearchParams): SearchTarget {
  const id = params.get('id');
  const entityKind = params.get('entityKind') as MailboxEntityKind;
  const domainId = params.get('domainId');
  const addressId = params.get('addressId');
  if (!id || !messageId.test(id) || !domainId || !identifier.test(domainId) || !addressId || !identifier.test(addressId) ||
      !kinds(query.folder).includes(entityKind) || (entityKind === 'inbound' && !/^email:.+/u.test(id))) invalid();
  return { id, entityKind, domainId, addressId };
}

async function signer(env: CloudflareEnv, workspace: WorkspaceContext) {
  const db = env.DB;
  const secret = env.SEARCH_PROOF_SIGNING_KEY;
  if (typeof secret !== 'string' || !/^[a-f0-9]{64}$/u.test(secret) || /^(..)(?:\1){31}$/u.test(secret)) {
    throw new ApiError(503, 'SEARCH_PROOF_UNAVAILABLE', '搜索凭证服务暂不可用。');
  }
  const session = await currentSearchSession(db, workspace.id);
  if (!session?.token_hash || session.user_id !== workspace.userId) denied();
  const until = Math.floor(Date.parse(session.expires_at) / 1000);
  if (!Number.isSafeInteger(until) || until <= now()) denied();
  // The cookie holder can compute token_hash. It only binds the session context.
  const sessionKey = createHmac('sha256', Buffer.from(secret, 'hex'))
    .update(JSON.stringify(['flaremail-active-search-session-v1', workspace.userId, workspace.id, session.token_hash]))
    .digest();
  const sign = (purpose: 'cursor' | 'revision' | 'proof', value: unknown) => createHmac('sha256', sessionKey)
    .update(JSON.stringify(['flaremail-active-search-v1', purpose, value]))
    .digest('base64url');
  return {
    expiresAt: Math.min(until, now() + lifetime),
    cursor: { sessionId: workspace.id, userId: workspace.userId, tokenHash: sign('cursor', null) },
    revision(row: ResultRow) {
      // Sign every private projection field in a stable order. The list never
      // loads text. Inline edits replace the AUTOINCREMENT search document.
      const { selectedBody: _, ...fields } = row;
      return sign('revision', Object.entries(fields).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    },
    proof(query: ActiveSearch, row: SearchTarget, revision: string, expires: number) {
      const mac = sign('proof', [scope(query), row.entityKind, row.id, row.domainId, row.addressId, revision, expires]);
      return `sp1.${expires}.${revision}.${mac}`;
    },
    async confirm(expires: number) {
      const current = await currentSearchSession(db, workspace.id);
      if (current?.user_id !== session.user_id || current.token_hash !== session.token_hash ||
          current.expires_at !== session.expires_at) denied();
      if (expires <= now()) stale();
    }
  };
}

function checkRow(row: ResultRow) {
  if (!messageId.test(row.id) || !identifier.test(row.domainId) || !identifier.test(row.addressId) ||
      !row.generation || !row.createdAt || !row.domainTime || !row.addressTime ||
      (!row.updatedAt && !(row.entityKind === 'inbound' && row.updatedAt === null))) stale();
  cursorTimestamp(row.sentAt);
  if (row.bodyId !== null) {
    const keyId = row.entityId.replace(/[^A-Za-z0-9_-]/gu, '_').slice(0, 128);
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(row.bodyId) || !row.objectDigest ||
        !/^[a-f0-9]{64}$/u.test(row.objectDigest) || !row.objectSize || row.objectSize < 0 ||
        !Number.isSafeInteger(row.objectSize) || row.objectSize > BODY_LIMITS.canonicalBytes ||
        row.objectKey !== `body/v1/${row.objectKind}/${keyId}/${row.bodyId}-${row.objectDigest}.json`) stale();
  }
}

export async function activeSearchPage(env: CloudflareEnv, workspace: WorkspaceContext, params: URLSearchParams) {
  const query = parse(params, false);
  const db = env.DB;
  const auth = await signer(env, workspace);
  verifyMailboxCursor(query, auth.cursor);
  if (query.identityFilter && !await mailboxIdentityFilterExists(db, workspace.userId, query.identityFilter)) {
    throw new ApiError(404, 'MAIL_IDENTITY_NOT_FOUND', '所选邮件身份不可用。');
  }
  const pages = await Promise.all(kinds(query.folder).map(kind => activeSearchRows(db, workspace.userId, query, kind)));
  const desc = (a: string, b: string) => a === b ? 0 : a > b ? -1 : 1;
  const rows = pages.flatMap(page => page.results).sort((a, b) =>
    desc(a.sentAt, b.sentAt) || desc(a.id, b.id) || desc(a.entityKind, b.entityKind));
  const messages = rows.slice(0, query.limit).map(row => {
    checkRow(row);
    const revision = auth.revision(row);
    return { id: row.id, entityKind: row.entityKind, folder: query.folder, ownerUserId: workspace.userId,
      domainId: row.domainId, addressId: row.addressId, status: 'active', subject: row.subject, sentAt: row.sentAt,
      read: Boolean(row.isRead), starred: Boolean(row.starred), deliveryStatus: row.deliveryStatus,
      revision, expiresAt: auth.expiresAt, proof: auth.proof(query, row, revision, auth.expiresAt) };
  });
  const last = messages.at(-1);
  const hasMore = rows.length > query.limit;
  const nextCursor = last && hasMore ? encodeMailboxCursor({ ...query, timestamp: last.sentAt,
    entityKind: last.entityKind, id: last.id }, auth.cursor) : null;
  await auth.confirm(auth.expiresAt);
  return { version: 1, ...scope(query), limit: query.limit, messages, nextCursor, hasMore };
}

export async function activeSearchBody(env: CloudflareEnv, workspace: WorkspaceContext, params: URLSearchParams, proof: string | null) {
  const query = parse(params, true);
  const selected = target(query, params);
  const match = proof && /^sp1\.([1-9]\d{9})\.([A-Za-z0-9_-]{43})\.[A-Za-z0-9_-]{43}$/u.exec(proof);
  if (!match || !proof) invalid();
  const expiresAt = Number(match[1]);
  const revision = match[2]!;
  const auth = await signer(env, workspace);
  if (!timingSafeEqual(Buffer.from(proof), Buffer.from(auth.proof(query, selected, revision, expiresAt)))) invalid();
  if (expiresAt <= now() || expiresAt > auth.expiresAt) stale();

  const current = async () => {
    const { results } = await activeSearchRows(env.DB, workspace.userId, query, selected.entityKind, selected);
    const row = results[0];
    if (!row || results.length !== 1 || auth.revision(row) !== revision) stale();
    checkRow(row);
    return row;
  };
  const row = await current();
  let body = row.selectedBody;
  if (row.bodyId !== null) {
    if (!env.BUCKET) throw new ApiError(503, 'BODY_STORAGE_UNAVAILABLE', '正文存储服务暂不可用。');
    body = (await readBodyObject(env.BUCKET, row.objectKey!, row.objectSize!, row.objectDigest!).catch(stale)).textBody;
    await current();
  } else if (row.entityKind === 'inbound' && typeof body === 'string' && utf8ByteLength(body) >= BODY_LIMITS.projectionTextBytes - 3) {
    throw new ApiError(409, 'BODY_INCOMPLETE', '无法确认正文完整性。');
  }
  if (typeof body !== 'string') stale();
  await auth.confirm(expiresAt);
  return { version: 1, ...selected, folder: query.folder, ownerUserId: workspace.userId, status: 'active',
    revision, expiresAt, body, bodyState: body.length ? 'text' : 'empty' };
}
