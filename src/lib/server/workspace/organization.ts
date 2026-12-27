import { createHash } from 'node:crypto';
import type { RequestEvent } from '@sveltejs/kit';
import { hashSessionToken } from '$lib/server/auth/token';
import type { CollectionTarget } from '$lib/server/db/collection-detail';
import { draftGuardFailed } from '$lib/server/db/drafts';
import { normalizedName } from '$lib/server/db/labels';
import { catalog, commitOrganization, confirmation, hasOrganizationStorage, selectedItem,
  type Action, type Actor, type ItemRow } from '$lib/server/db/organization';
import { ApiError } from '$lib/server/http/api';
import { getRequestEnv, requireWorkspaceMailboxSession } from '$lib/server/workspace-api';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const hash = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
const identifier = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9:._-]{1,128}$/u.test(v);
const actions: Action[] = ['renameLabel','deleteLabel','addLabel','removeLabel','star','unstar','read','unread','archive','unarchive'];

export function invalid(): never {
  throw new ApiError(400,'ORGANIZATION_INVALID','整理操作参数无效。');
}
function conflict(): never {
  throw new ApiError(409,'ORGANIZATION_CONFLICT','标签、邮件、身份或操作已变更，请重新检查。');
}
function unknown(): never {
  throw new ApiError(503,'ORGANIZATION_UNKNOWN','无法确认整理结果，请只查询原操作。',undefined,undefined,false);
}

export async function organizationScope(event: RequestEvent) {
  const workspace = await requireWorkspaceMailboxSession(event);
  const token = event.locals.workspaceSessionToken;
  if (!token) conflict();
  const db = getRequestEnv(event)!.DB;
  const operation = event.request.headers.get('x-organization-operation-id');
  const digest = event.request.headers.get('x-organization-request-sha256');
  if (event.url.search || (event.request.method !== 'GET' && (operation !== null || digest !== null))) invalid();
  if (!await db.prepare("SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version IN (47,48,49,50,51)").first()
    || !await hasOrganizationStorage(db)) {
    throw new ApiError(503,'ORGANIZATION_UNAVAILABLE','当前版本暂不支持此整理操作。',undefined,undefined,false);
  }
  return { db, actor: { ...workspace, tokenHash: await hashSessionToken(token) }, operation, digest };
}

async function labels(db: D1Database, a: Actor) {
  const { results } = await catalog(db,a);
  if (!results.length || results.length > 100) conflict();
  return results.filter(l => l.id !== null).map(({ snapshot, ...label }) => {
    const normalized = normalizedName(label.name);
    if (!identifier(label.id) || normalized.name !== label.name || normalized.key !== label.nameKey) conflict();
    return { ...label, revision: sha(snapshot) };
  });
}

type Target = CollectionTarget & { revision?: string };
type Input = {
  ownerUserId: string; targets: Target[]; action: Action; operationId: string;
  labelId: string | null; labelRevision: string | null; name: string | null;
};

// Check the number of JSON member separators outside quoted strings as
// well as each exact shape. JSON.parse alone accepts duplicate escaped keys.
function parse(a: Actor, bytes: Uint8Array, preview: boolean) {
  let input: Input, keys = 0, quoted = false;
  for (let i=0;i<bytes.length;i++) {
    if (quoted && bytes[i] === 92) i++;
    else if (bytes[i] === 34) quoted = !quoted;
    else if (!quoted && bytes[i] === 58) keys++;
  }
  try { input = JSON.parse(new TextDecoder('utf-8',{ fatal: true }).decode(bytes)); }
  catch { invalid(); }
  const top = preview ? 2 : 7, fields = preview ? 5 : 6;
  if (!input || input.ownerUserId !== a.userId || Object.keys(input).length !== top ||
    !Array.isArray(input.targets) || input.targets.length > 8 || keys !== top + fields*input.targets.length) invalid();
  const seen = new Set<string>();
  for (const t of input.targets) {
    if (!t || Object.keys(t).length !== fields || !identifier(t.addressId) || !identifier(t.domainId)
      || typeof t.id !== 'string' || !/^[A-Za-z0-9:._-]{1,256}$/u.test(t.id)
      || !['message','draft','inbound'].includes(t.entityKind) || !['inbox','sent','drafts'].includes(t.folder)
      || (t.entityKind === 'draft') !== (t.folder === 'drafts')
      || (t.entityKind === 'inbound' && (t.folder !== 'inbox' || !/^email:.+/u.test(t.id)))
      || /^email:/iu.test(t.entityKind === 'inbound' ? t.id.slice(6) : t.id)
      || (!preview && !hash(t.revision))) invalid();
    const key = t.entityKind+':'+t.id;
    if (seen.has(key)) invalid();
    seen.add(key);
  }
  if (preview) {
    if (!seen.size) invalid();
    return input;
  }
  const { action, labelId, labelRevision, name, operationId } = input;
  if (!actions.includes(action) || typeof operationId !== 'string'
    || (action === 'renameLabel' || action === 'deleteLabel') !== (seen.size === 0)
    || (action.endsWith('Label') ? !identifier(labelId) || !hash(labelRevision) : labelId !== null || labelRevision !== null)
    || (action === 'renameLabel' ? typeof name !== 'string' || /\p{Cs}/u.test(name) || normalizedName(name).name !== name : name !== null)) invalid();
  return input;
}

async function items(db: D1Database, a: Actor, targets: Target[]) {
  return Promise.all(targets.map(t => selectedItem(db,a,t)));
}

export async function previewOrganization(db: D1Database, a: Actor, bytes?: Uint8Array) {
  const rows = bytes ? await items(db,a,parse(a,bytes,true).targets) : [];
  const current = await labels(db,a);
  return { version: 1, ownerUserId: a.userId, labels: current, items: rows.map(row => {
    if (!row) conflict();
    const { snapshot,links,isRead,starred,...fields } = row;
    const labelIds: string[] = JSON.parse(links);
    if (labelIds.some(id => !current.some(l => l.id === id))) conflict();
    return { ...fields, read: !!isRead, starred: !!starred, labelIds, revision: sha(snapshot) };
  }) };
}

function expiry(operation: string) {
  if (!/^\d{10}\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(operation)) invalid();
  const now = Math.floor(Date.now()/1000), issued = Number(operation.slice(0,10));
  if (issued > now+60) invalid();
  if (issued+86400 <= now) throw new ApiError(410,'ORGANIZATION_EXPIRED','整理回执已过期。');
  return issued+86400;
}

async function proof(db: D1Database, a: Actor, operation: string, digest: string) {
  const row = await confirmation(db,a,operation).catch(unknown);
  if (!row) return null;
  if (row.requestSha256 !== digest) conflict();
  return { version: 1, ownerUserId: a.userId, outcome: 'committed', ...row };
}

export async function lookupOrganization(db: D1Database, a: Actor, operation: string, digest: string) {
  expiry(operation);
  if (!hash(digest)) invalid();
  const receipt = await proof(db,a,operation,digest);
  if (!receipt) throw new ApiError(404,'ORGANIZATION_UNCONFIRMED','未查到可确认的整理回执。');
  return receipt;
}

function transition(row: ItemRow, action: Action, labelId: string | null) {
  switch (action) {
    case 'addLabel': return !JSON.parse(row.links).includes(labelId);
    case 'removeLabel': return JSON.parse(row.links).includes(labelId);
    case 'star': return row.starred === 0;
    case 'unstar': return row.starred === 1;
    case 'read': return row.entityKind !== 'draft' && row.isRead === 0;
    case 'unread': return row.entityKind !== 'draft' && row.isRead === 1;
    case 'archive': return row.folder === 'inbox' && row.archivedAt === null;
    case 'unarchive': return row.folder === 'inbox' && row.archivedAt !== null;
    default: return false;
  }
}

export async function organize(db: D1Database, a: Actor, bytes: Uint8Array) {
  const { operationId, action, labelId, labelRevision, name, targets } = parse(a,bytes,false);
  const expiresAt = expiry(operationId);
  const requestSha256 = sha(JSON.stringify(['organization-v1',operationId,a.userId,action,labelId,labelRevision,name,
    targets.map(t => [t.entityKind,t.id,t.folder,t.addressId,t.domainId,t.revision])]));
  const lookup = () => proof(db,a,operationId,requestSha256);
  const prior = await lookup();
  if (prior) return prior;
  const label = labelId ? (await catalog(db,a)).results.find(l => l.id === labelId) ?? null : null;
  const rows = await items(db,a,targets);
  const valid = rows.filter((row,i): row is ItemRow => !!row &&
    sha(row.snapshot) === targets[i].revision && transition(row,action,labelId));
  if ((labelId && (!label || sha(label.snapshot) !== labelRevision || label.name === name))
    || valid.length !== targets.length) return await lookup() ?? conflict();
  try {
    await commitOrganization(db,a,{ operationId,action,requestSha256,expiresAt },label,name ? normalizedName(name) : null,valid);
  } catch (error) {
    return await lookup() ?? (draftGuardFailed(error) ? conflict() : unknown());
  }
  return await lookup() ?? unknown();
}
