import { realDraftLineageKind } from '$lib/server/db/draft-lineage';
import { requireUnreservedDraft } from './draft-reservation';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { RequestEvent } from '@sveltejs/kit';
import { sanitizeFilename } from '$lib/domain/mail';
import { utf8ByteLength } from '$lib/domain/utf8';
import { hashSessionToken } from '$lib/server/auth/token';
import { prepareBodyObject, type PreparedBodyObject, projectBody, readBodyObject } from '$lib/server/body';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import type { CollectionTarget } from '$lib/server/db/collection-detail';
import { commitComposition, compositionReceipt, compositionRow, hasCompositionStorage, reserveComposition,
  type CompositionRow } from '$lib/server/db/composition';
import { draftGuardFailed } from '$lib/server/db/drafts';
import { hasCreateStorage } from '$lib/server/db/draft-create';
import type { Actor } from '$lib/server/db/organization';
import { ApiError } from '$lib/server/http/api';
import { getRequestEnv, requireWorkspaceMailboxSession } from '$lib/server/workspace-api';
import { attachmentExport } from './attachment-export';
import { plainText } from './collection-detail';
import { changedFields, composeLocal, conflict, decode, digest, editable, exact, identifier, identities, invalid, sourceMode, verifyThread } from './composition-fields';
import { nextDraftTime } from './draft-version';
import { cleanupKeyHasEntityScope } from './r2-cleanup';
import { historicalEligibility,verifyHistoricalReply } from './historical-reply';

const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const idPattern = /^[a-zA-Z0-9:._-]{1,256}$/u;
export function unknown(): never {
  throw new ApiError(503,'COMPOSITION_UNKNOWN','无法确认草稿保存结果，请只查询原操作。',undefined,undefined,false);
}

export async function compositionScope(event: RequestEvent) {
  const workspace = await requireWorkspaceMailboxSession(event);
  const token = event.locals.workspaceSessionToken;
  if (!token) conflict();
  const env = getRequestEnv(event)!;
  if (event.request.method !== 'GET' && (event.url.search || event.request.headers.has('x-composition-operation-id')
    || event.request.headers.has('x-composition-request-sha256'))) invalid();
  if (!await env.DB.prepare("SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version IN (48,49,50,51,52,53,54,55,56)").first()
    || !await hasCompositionStorage(env.DB)) {
    throw new ApiError(503,'COMPOSITION_UNAVAILABLE','当前版本不支持此草稿操作。',undefined,undefined,false);
  }
  return { env, a: { ...workspace,tokenHash: await hashSessionToken(token) } };
}

export function parseComposition(a: Actor, bytes: Uint8Array, fields: string[],optional: string[] = []) {
  let input;
  try { input = decode(new TextDecoder('utf-8',{ fatal: true }).decode(bytes)); }
  catch { invalid(); }
  if (!exact(input,['ownerUserId','target',...fields,...optional.filter(k=>input && Object.hasOwn(input,k))]) || input.ownerUserId !== a.userId ||
    !exact(input.target,['entityKind','id','folder','addressId','domainId'])) invalid();
  const t = input.target as CollectionTarget;
  if (typeof t.id !== 'string' || !idPattern.test(t.id) || !identifier(t.addressId) || !identifier(t.domainId)
    || !['message','draft','inbound'].includes(t.entityKind) || !['inbox','sent','drafts'].includes(t.folder)
    || (t.entityKind === 'draft') !== (t.folder === 'drafts')
    || (t.entityKind === 'inbound' && (t.folder !== 'inbox' || !/^email:.+/u.test(t.id)))
    || /^email:/iu.test(t.entityKind === 'inbound' ? t.id.slice(6) : t.id)) invalid();
  return { input,t };
}

type File = { id: string; filename: string; mime: string; size: number; key: string; sha256: string;
  state: string; inline: number; cid: string | null; disposition: string; retiring: string | null; shared: number; created: string };

function usable(f: File) {
  return !f.shared && f.state === 'ready' && f.retiring === null && digest(f.sha256)
    && idPattern.test(f.id) && f.filename === sanitizeFilename(f.filename)
    && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(f.filename) && utf8ByteLength(f.filename)<=255
    && Number.isSafeInteger(f.size) && f.size>=0 && f.size<=8*1024*1024
    && f.inline === 0 && f.disposition === 'attachment' && f.cid === null;
}
function forwardable(row: CompositionRow, f: File) {
  return usable(f) && f.mime === 'text/plain' && /\.txt$/iu.test(f.filename) && f.size<=256*1024
    && (row.entityKind === 'inbound' ? row.archivedAt === null : row.folder === 'sent');
}
const fileInfo = (f: File) => ({ id: f.id,filename: f.filename,contentType: f.mime,size: f.size,sha256: f.sha256 });

export async function compositionHead(env: CloudflareEnv,key: string,size: number,sum: string) {
  if (!env.BUCKET) conflict();
  const o = await env.BUCKET.head(key).catch(conflict);
  if (!o || o.key !== key || !o.version?.trim() || o.size !== size ||
    (o.checksums?.sha256 && Buffer.from(o.checksums.sha256).toString('hex') !== sum)) conflict();
  return o;
}

// Stage-real-only metadata proof, used for both HEAD metadata and the
// actual GET response whose bytes are verified. Do not let a normal HEAD
// excuse contradictory native checksum/identity/encoding on GET.
function stagedRealObject(o:R2Object,key:string,size:number,sum:string,mime:string,version?:string) {
  const native=o.checksums?.sha256;
  if(o.key!==key || o.size!==size || !native || native.byteLength!==32 ||
    Buffer.from(native).toString('hex')!==sum || typeof o.version!=='string' ||
    !/^[\x21-\x7e]{1,256}$/u.test(o.version) || o.version.trim()!==o.version || (version!==undefined&&o.version!==version) ||
    o.httpMetadata?.contentType!==mime || o.httpMetadata.contentEncoding!==undefined) conflict();
}
export function verifyStagedRealFileObject(o:R2Object,file:File,version?:string) {
  stagedRealObject(o,file.key,file.size,file.sha256,file.mime,version);
  const meta=o.customMetadata;
  if(!meta || Object.keys(meta).length!==2 || meta.attachmentId!==file.id || meta.lifecycle!=='draft') conflict();
}
export function verifyStagedRealBodyObject(o:R2Object,key:string,size:number,sum:string,version?:string) {
  stagedRealObject(o,key,size,sum,'application/json; charset=utf-8',version);
  // Modern conditional composition uploads have no custom metadata: the
  // canonical body key, DB SHA and exact native SHA/version bind the object.
  // Legacy objects lacking that proof are not a real-send source.
  if(Object.keys(o.customMetadata??{}).length) conflict();
}

async function versions(env: CloudflareEnv,row: CompositionRow,files: File[],stagedReal=false) {
  const result: string[] = [];
  if (row.bodyId) {
    if (!row.objectKey || !row.objectSize || !digest(row.objectDigest) ||
      !cleanupKeyHasEntityScope(row.objectKey,row.entityId,row.bodyId)) conflict();
    const o=await compositionHead(env,row.objectKey,row.objectSize,row.objectDigest);
    if(stagedReal)verifyStagedRealBodyObject(o,row.objectKey,row.objectSize,row.objectDigest);
    result.push(o.version);
  }
  let total = 0;
  for (const f of files) {
    if (!usable(f) || !f.key.startsWith('outbound/v1/') || !cleanupKeyHasEntityScope(f.key,row.entityId,f.id)
      || !/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/u.test(f.mime) || (total+=f.size)>12*1024*1024) conflict();
    const o = await compositionHead(env,f.key,f.size,f.sha256);
    if (!o.checksums?.sha256 || o.customMetadata?.attachmentId !== f.id ||
      o.customMetadata?.lifecycle !== 'draft' || o.httpMetadata?.contentType !== f.mime) conflict();
    if(stagedReal)verifyStagedRealFileObject(o,f);
    result.push(o.version);
  }
  return result;
}

export async function loadComposition(env: CloudflareEnv,a: Actor,t: CollectionTarget,stagedReal=false) {
  if (stagedReal && t.entityKind!=='draft') conflict();
  const row = await compositionRow(env.DB,a,t,stagedReal);
  if (!row) conflict();
  if(stagedReal){
    const kind=realDraftLineageKind(row.lineagePin,a.userId,row.entityId);
    if(!kind||((kind==='manual'||kind==='forward')&&(row.parent!==null||row.inReplyTo!==null||row.refs!==null)))
      throw new ApiError(409,'REAL_SEND_LINEAGE_UNVERIFIED','草稿来源暂不可验证，请重新选择明确支持的新建、单人回复或转发草稿。',undefined,undefined,false);
  }
  identities(row);
  const files: File[] = JSON.parse(row.files);
  const draft = t.entityKind === 'draft';
  if (draft && (!Number.isSafeInteger(row.attachmentRevision) || !Number.isFinite(Date.parse(row.updatedAt)))) conflict();
  const observed = draft ? await versions(env,row,files,stagedReal) : [];
  // Keep previous selection hashes byte-identical for rows without the new
  // marker. Proven rows bind the added projection and must be reselected.
  const revisionFields=Object.keys(row).filter(k=>k!=='lineagePin' && (k!=='replyAuthority' || (row.replyAuthority && row.replyAuthority!=='[]')));
  const revision = sha(JSON.stringify([revisionFields.sort().map(k => row[k as keyof CompositionRow]),observed]));
  const recheckObjects = async () => {
    if (draft && JSON.stringify(await versions(env,row,files,stagedReal)) !== JSON.stringify(observed)) conflict();
  };
  const recheck = async () => {
    await recheckObjects();
    const current = await compositionRow(env.DB,a,t,stagedReal);
    if (!current || JSON.stringify(current) !== JSON.stringify(row)) conflict();
  };
  return { row,files,revision,recheck,recheckObjects,observed };
}

export async function selectComposition(env: CloudflareEnv,a: Actor,bytes: Uint8Array) {
  const { t } = parseComposition(a,bytes,[]);
  const { row,files,revision,recheck } = await loadComposition(env,a,t);
  const base = { version: 1,ownerUserId: a.userId,target: t,revision,subject: row.subject,archivedAt: row.archivedAt };
  if (t.entityKind !== 'draft') {
    return { ...base,from: identities(row).from,attachments: files.filter(f => forwardable(row,f)).map(fileInfo) };
  }
  const body = await plainText(env,row);
  await recheck();
  return { ...base,...editable(row),body,updatedAt: row.updatedAt,bodyRevision: row.bodyId,
    attachmentRevision: row.attachmentRevision,attachments: files.map(fileInfo) };
}

async function requireReplyStorage(env: CloudflareEnv) {
  if (!await hasCreateStorage(env.DB)) {
    throw new ApiError(503,'COMPOSITION_UNAVAILABLE','当前版本不支持单人回复草稿。',undefined,undefined,false);
  }
}

export async function replyAvailability(env: CloudflareEnv,a: Actor,bytes: Uint8Array) {
  if (bytes[0]===0xef && bytes[1]===0xbb && bytes[2]===0xbf) invalid();
  const { input,t } = parseComposition(a,bytes,['revision']);
  const { revision } = input;
  if (t.entityKind !== 'inbound' || t.folder !== 'inbox' || !digest(revision)) invalid();
  await requireReplyStorage(env);
  const source = await loadComposition(env,a,t);
  if (revision !== source.revision || source.row.archivedAt !== null) conflict();
  verifyThread(source.row);
  composeLocal(source.row,'reply',null);
  await source.recheck();
  await requireReplyStorage(env);
  return { version: 1,ownerUserId: a.userId,target: t,revision,mode: 'reply' as const,available: true };
}

// Eligibility is only permission to attempt verification on a user action.
export async function historicalReplyAvailability(env: CloudflareEnv,a: Actor,bytes: Uint8Array) {
  if (bytes[0]===0xef && bytes[1]===0xbb && bytes[2]===0xbf) invalid();
  const { input,t } = parseComposition(a,bytes,['revision']);
  const { revision }=input;
  if (t.entityKind!=='inbound' || t.folder!=='inbox' || !digest(revision)) invalid();
  await requireReplyStorage(env);
  const source=await loadComposition(env,a,t);
  if (source.revision!==revision) conflict();
  const observed=await historicalEligibility(env,a,source.row);
  await source.recheck();
  if ((await historicalEligibility(env,a,source.row)).snapshot!==observed.snapshot) conflict();
  await requireReplyStorage(env);
  return {version:1,ownerUserId:a.userId,target:t,revision,mode:'reply' as const,verificationRequired:true};
}

export async function previewComposition(env: CloudflareEnv,a: Actor,bytes: Uint8Array,historical = false) {
  const { input,t } = parseComposition(a,bytes,['revision','mode','includeText','attachments']);
  const { revision,mode,includeText,attachments } = input;
  if (t.entityKind === 'draft' || !digest(revision) || !sourceMode(mode) || (mode === 'reply' && (t.entityKind !== 'inbound' || t.folder !== 'inbox'))
    || typeof includeText !== 'boolean' || !Array.isArray(attachments) || attachments.length>3
    || (historical && mode!=='reply') || (mode !== 'forward' && attachments.length) || (mode === 'forward' && !includeText && !attachments.length)) invalid();
  if (mode === 'reply') {
    if (bytes[0]===0xef && bytes[1]===0xbb && bytes[2]===0xbf) invalid();
    await requireReplyStorage(env);
  }
  const source = await loadComposition(env,a,t);
  if (revision !== source.revision) conflict();
  if (mode === 'reply') {
    if (source.row.archivedAt !== null) conflict();
    verifyThread(source.row);
  }
  const verified = historical ? await verifyHistoricalReply(env,a,source.row,revision) : null;
  const quote = includeText ? await plainText(env,source.row) : null;
  const draft = composeLocal(verified?.verifiedRow ?? source.row,mode,quote);
  const chosen = [];
  const seen = new Set<string>();
  for (const pin of attachments) {
    if (!exact(pin,['id','sha256','exportRevision','inboxRevision']) || typeof pin.id !== 'string' || seen.has(pin.id)
      || !digest(pin.sha256) || typeof pin.exportRevision !== 'string') invalid();
    seen.add(pin.id);
    const f = source.files.find(file => file.id === pin.id);
    if (!f || !forwardable(source.row,f) || f.sha256 !== pin.sha256) conflict();
    const inbox = t.entityKind === 'inbound';
    const headers = new Headers();
    if (inbox && typeof pin.inboxRevision === 'string' && /^i3\.[a-f0-9]{64}$/u.test(pin.inboxRevision)) {
      headers.set('x-inbox-revision',pin.inboxRevision);
    }
    else if (inbox || pin.inboxRevision !== null) invalid();
    const metadata = await attachmentExport(env,a.userId,t.id,f.id,new URLSearchParams({
      entityKind: t.entityKind,folder: t.folder,mode: 'metadata'
    }),headers,inbox ? { sessionId: a.id } : undefined);
    if (metadata instanceof Response || metadata.exportRevision !== pin.exportRevision || metadata.sha256 !== f.sha256) conflict();
    chosen.push({ ...fileInfo(f),exportRevision: pin.exportRevision,inboxRevision: pin.inboxRevision });
  }
  await verified?.checkVersion();
  await source.recheck();
  if (mode === 'reply') await requireReplyStorage(env);
  return { version: 1,ownerUserId: a.userId,target: t,revision,mode,includeText,localOnly: true,
    draft: { ...draft,attachments: chosen },...(verified ? {historicalProof:verified.proof} : {}) };
}

export function expiry(operation: string) {
  if (!/^\d{10}\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(operation)) invalid();
  const now = Math.floor(Date.now()/1000), issued = Number(operation.slice(0,10));
  if (issued>now+60) invalid();
  if (issued+86400<=now) throw new ApiError(410,'COMPOSITION_EXPIRED','草稿回执已过期。');
  return issued+86400;
}
async function proof(db: D1Database,a: Actor,id: string,operation: string,sum: string) {
  const receipt = await compositionReceipt(db,a,id,operation).catch(unknown);
  if (!receipt) return null;
  if (receipt.requestSha256 !== sum) conflict();
  return { version: 1,outcome: 'committed',ownerUserId: a.userId,entityKind: 'draft',folder: 'drafts',...receipt };
}
export async function lookupComposition(db: D1Database,a: Actor,q: URLSearchParams,headers: Headers) {
  const id = q.get('id'),operation = headers.get('x-composition-operation-id'),sum = headers.get('x-composition-request-sha256');
  if (q.size !== 3 || q.get('entityKind') !== 'draft' || q.get('folder') !== 'drafts' ||
    !id || !idPattern.test(id) || /^email:/iu.test(id) || !operation || !digest(sum)) invalid();
  expiry(operation);
  const receipt = await proof(db,a,id,operation,sum);
  if (!receipt) throw new ApiError(404,'COMPOSITION_UNCONFIRMED','没有可确认的草稿回执。');
  return receipt;
}

export async function uploadCompositionBody(env: CloudflareEnv,staged: PreparedBodyObject,text: string,stagedReal=false) {
  if (!env.BUCKET) unknown();
  const uploaded = await env.BUCKET.put(staged.key,staged.bytes,{ onlyIf: { etagDoesNotMatch: '*' },
    sha256: staged.sha256,httpMetadata: { contentType: 'application/json; charset=utf-8' } }).catch(unknown);
  if (!uploaded || uploaded.size !== staged.sizeBytes || !uploaded.version) unknown();
  if(stagedReal)verifyStagedRealBodyObject(uploaded,staged.key,staged.sizeBytes,staged.sha256);
  const verified = await readBodyObject(env.BUCKET,staged.key,staged.sizeBytes,staged.sha256,stagedReal?
    o=>verifyStagedRealBodyObject(o,staged.key,staged.sizeBytes,staged.sha256,uploaded.version):undefined).catch(conflict);
  if (verified.textBody !== text || verified.htmlBody) conflict();
  return uploaded.version;
}

export async function checkCompositionBody(env: CloudflareEnv,staged: PreparedBodyObject,version: string | undefined,stagedReal=false) {
  const o=await compositionHead(env,staged.key,staged.sizeBytes,staged.sha256);
  if(o.version!==version)conflict();
  if(stagedReal)verifyStagedRealBodyObject(o,staged.key,staged.sizeBytes,staged.sha256,version);
}

export async function patchComposition(env: CloudflareEnv,a: Actor,bytes: Uint8Array) {
  const { input,t } = parseComposition(a,bytes,['revision','operationId','expectedUpdatedAt','bodyRevision',
    'attachmentRevision','attachmentIds','patch']);
  const { revision,operationId,expectedUpdatedAt,bodyRevision,attachmentRevision,attachmentIds } = input;
  if (t.entityKind !== 'draft' || !digest(revision) || typeof operationId !== 'string' || typeof expectedUpdatedAt !== 'string'
    || (bodyRevision !== null && !identifier(bodyRevision)) || !Number.isSafeInteger(attachmentRevision)
    || !Array.isArray(attachmentIds) || attachmentIds.length>10 || attachmentIds.some(id => typeof id !== 'string')) invalid();
  const expiresAt = expiry(operationId), requestSha256 = sha(bytes);
  const lookup = () => proof(env.DB,a,t.id,operationId,requestSha256);
  const prior = await lookup();
  if (prior) return prior;
  try {
    await requireUnreservedDraft(env.DB,a.userId,t.id);
    const { row,files,revision: current,recheck } = await loadComposition(env,a,t);
    if (revision !== current || row.updatedAt !== expectedUpdatedAt || row.bodyId !== bodyRevision ||
      row.attachmentRevision !== attachmentRevision || JSON.stringify(attachmentIds) !== JSON.stringify(files.map(f => f.id))) conflict();
    const patch = input.patch as Record<string,unknown>;
    const fields = changedFields(row,patch);
    const previous = await plainText(env,row);
    const edit = { operationId,requestSha256,expiresAt,time: nextDraftTime(row.updatedAt),
      cleanup: new Date(Date.now()+86400000).toISOString() };
    let staged = null;
    if ('body' in patch && patch.body !== previous) {
      if (typeof patch.body !== 'string' || /[\0\p{Cs}]/u.test(patch.body) || utf8ByteLength(patch.body)>1024*1024) invalid();
      staged = await prepareBodyObject('draft',row.id,patch.body,'',{ canonicalBytes: 2*1024*1024 }).catch(invalid);
      fields.body = staged ? projectBody(patch.body).textBody : patch.body;
      fields.body_object_id = staged?.id ?? null;
    }
    if (!Object.keys(fields).length) conflict();
    let stagedVersion: string | undefined;
    if (staged) {
      if (!env.BUCKET) unknown();
      const reservation = await reserveComposition(env.DB,a,row,edit,staged).catch(unknown);
      if (!reservation?.success || !reservation.meta) unknown();
      if (reservation.meta.changes !== 1) conflict();
      stagedVersion = await uploadCompositionBody(env,staged,staged.body.textBody);
    }
    await recheck();
    if (staged) await checkCompositionBody(env,staged,stagedVersion);
    // Never delete a staged object on an ambiguous write. The reservation
    // stays cleanup-eligible unless the atomic activation committed.
    await commitComposition(env.DB,a,row,edit,fields,staged);
  } catch (error) {
    const winner = await lookup();
    if (winner) return winner;
    if (error instanceof ApiError) throw error;
    if (draftGuardFailed(error)) conflict();
    unknown();
  }
  return await lookup() ?? unknown();
}
