import { createHash } from 'node:crypto';
import { isMailInboxCategory, resolveInboxCategory, type MailInboxCategory } from '$lib/domain/mail';
import { hasCompositionStorage } from '$lib/server/db/composition';
import { hasFileStorage } from '$lib/server/db/draft-files';
import { hasSendStorage } from '$lib/server/db/confirmed-send';
import { hasRestoreStorage } from '$lib/server/db/trash-restore';
import type { RequestEvent } from '@sveltejs/kit';
import { hashSessionToken } from '$lib/server/auth/token';
import type { CollectionTarget } from '$lib/server/db/collection-detail';
import { draftGuardFailed } from '$lib/server/db/drafts';
import { normalizedName } from '$lib/server/db/labels';
import { catalog, commitOrganization, confirmation, hasOrganizationStorage, selectedItem,
  filingItem, hasFilingStorage, type FilingRow,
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
  if (!await db.prepare("SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version IN (47,48,49,50,51,52,53,54,55,56)").first()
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

type Target = CollectionTarget & { revision?: string; addressEmail?: string };
type Scope = { section: 'inbox'|'archive'|'drafts'|'sent'|'starred'|'label'; labelId: string|null; category: MailInboxCategory|'all' };
type Input = {
  ownerUserId: string; targets: Target[]; action: Action; operationId: string;
  scope: Scope; category: MailInboxCategory|null;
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
  const filing = input?.action==='trash' || input?.action==='setCategory';
  const top = filing ? (preview?5:6) : (preview?2:7);
  const fields = (preview?5:6)+(filing?1:0);
  if (!input || input.ownerUserId !== a.userId || Object.keys(input).length !== top ||
    !Array.isArray(input.targets) || input.targets.length > 8 || keys !== top + (filing?3:0) + fields*input.targets.length) invalid();
  if (filing) {
    const s = input.scope;
    if (!input.targets.length || (!preview && typeof input.operationId!=='string')
      || (bytes[0]===239 && bytes[1]===187 && bytes[2]===191)
      || !s || Object.keys(s).length!==3 || !['inbox','archive','sent','drafts','starred','label'].includes(s.section)
      || (s.section==='label' ? !identifier(s.labelId) : s.labelId!==null)
      || (s.category!=='all' && (s.section!=='inbox' || !isMailInboxCategory(s.category)))
      || (input.action==='trash' ? input.category!==null :
        s.section!=='inbox' || (input.category!==null && !isMailInboxCategory(input.category)))) invalid();
  }
  const first = input.targets[0];
  const seen = new Set<string>();
  for (const t of input.targets) {
    if (!t || Object.keys(t).length !== fields || !identifier(t.addressId) || !identifier(t.domainId)
      || typeof t.id !== 'string' || !/^[A-Za-z0-9:._-]{1,256}$/u.test(t.id)
      || !['message','draft','inbound'].includes(t.entityKind) || !['inbox','sent','drafts'].includes(t.folder)
      || (t.entityKind === 'draft') !== (t.folder === 'drafts')
      || (t.entityKind === 'inbound' && (t.folder !== 'inbox' || !/^email:.+/u.test(t.id)))
      || /^email:/iu.test(t.entityKind === 'inbound' ? t.id.slice(6) : t.id)
      || (filing && (typeof t.addressEmail!=='string' || !t.addressEmail || t.addressEmail.length>254
        || t.addressId!==first.addressId || t.domainId!==first.domainId || t.addressEmail!==first.addressEmail
        || (input.action==='trash' && t.id.includes('.'))))
      || (!preview && !hash(t.revision))) invalid();
    const key = t.entityKind+':'+t.id;
    if (seen.has(key)) invalid();
    seen.add(key);
  }
  if (preview || filing) {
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

async function filingSelection(db: D1Database,a: Actor,input: Input,preview: boolean) {
  if (!await hasFilingStorage(db) || !await hasRestoreStorage(db) || !await hasCompositionStorage(db)
    || !await hasFileStorage(db) || !await hasSendStorage(db)) {
    throw new ApiError(503,'ORGANIZATION_UNAVAILABLE','当前版本不支持移入垃圾箱或分类。',undefined,undefined,false);
  }
  const { targets,action,scope,category } = input;
  const rows: FilingRow[] = [];
  const selected = await Promise.all(targets.map(t => filingItem(db,a,t)));
  // Read names after membership. A concurrent rename invalidates the earlier
  // row's catalog generation, so an old name can never authorize a new label.
  const current = await labels(db,a);
  const items = selected.map((row,i) => {
    if (!row || row.addressEmail!==targets[i].addressEmail) conflict();
    const { snapshot,links,isRead,starred,categorySender,override,automatic,...fields } = row;
    const labelIds: string[] = JSON.parse(links);
    if (labelIds.some(id => !current.some(l => l.id===id))) conflict();
    const inbox = row.folder==='inbox' && row.archivedAt===null;
    const inboxCategory = inbox ? resolveInboxCategory(categorySender,row.subject,override,automatic) : null;
    const member = scope.section==='inbox' ? inbox && (scope.category==='all' || scope.category===inboxCategory)
      : scope.section==='archive' ? row.folder==='inbox' && row.archivedAt!==null
      : scope.section==='starred' ? !!row.starred
      : scope.section==='label' ? labelIds.includes(scope.labelId!)
      : row.folder===scope.section;
    if (!member || (action==='setCategory' && override===category)) conflict();
    const revision = sha(JSON.stringify([action,category,scope.section,scope.category,scope.labelId,snapshot]));
    if (!preview && targets[i].revision!==revision) conflict();
    rows.push(row);
    return { ...fields,read: !!isRead,starred: !!starred,labelIds,inboxCategory,
      inboxCategoryOverride: inbox ? override : null,revision };
  });
  return { rows,public: { version: 1,ownerUserId: a.userId,action,scope,category,labels: current,items } };
}

export async function previewOrganization(db: D1Database, a: Actor, bytes?: Uint8Array) {
  const input = bytes ? parse(a,bytes,true) : null;
  if (input?.action==='trash' || input?.action==='setCategory') return (await filingSelection(db,a,input,true)).public;
  const rows = input ? await items(db,a,input.targets) : [];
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
  const input = parse(a,bytes,false);
  const { operationId, action, labelId, labelRevision, name, targets } = input;
  const filing = action==='trash' || action==='setCategory';
  const expiresAt = expiry(operationId);
  const requestSha256 = filing ? createHash('sha256').update(bytes).digest('hex') : sha(JSON.stringify(['organization-v1',operationId,a.userId,action,labelId,labelRevision,name,
    targets.map(t => [t.entityKind,t.id,t.folder,t.addressId,t.domainId,t.revision])]));
  const lookup = () => proof(db,a,operationId,requestSha256);
  const prior = await lookup();
  if (prior) return prior;
  if (filing) {
    try {
      const { rows } = await filingSelection(db,a,input,false);
      await commitOrganization(db,a,{ operationId,action,requestSha256,expiresAt },null,null,rows,input.category);
    } catch (error) {
      const winner = await lookup();
      if (winner) return winner;
      if (error instanceof ApiError) throw error;
      if (draftGuardFailed(error)) conflict();
      unknown();
    }
    return await lookup() ?? unknown();
  }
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
