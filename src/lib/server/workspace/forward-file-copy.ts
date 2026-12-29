import { requireUnreservedDraft } from './draft-reservation';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { RequestEvent } from '@sveltejs/kit';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import type { CollectionTarget } from '$lib/server/db/collection-detail';
import { hasCompositionStorage } from '$lib/server/db/composition';
import { commitFile, hasFileStorage, reserveFile, type FileEdit } from '$lib/server/db/draft-files';
import { draftGuardFailed } from '$lib/server/db/drafts';
import type { Actor } from '$lib/server/db/organization';
import { ApiError, readJsonBytes } from '$lib/server/http/api';
import { MAX_OUTBOUND_ATTACHMENT_BYTES as fileLimit, MAX_OUTBOUND_ATTACHMENT_COUNT as countLimit,
  MAX_OUTBOUND_ATTACHMENT_TOTAL_BYTES as totalLimit } from '$lib/server/outbound/gateway';
import { attachmentKey } from './attachment';
import { readVerified } from './attachment-export';
import { checkSignature, ordinaryFileType } from './binary-export';
import { expiry, loadComposition, parseComposition, unknown } from './composition';
import { conflict, digest, exact, identifier, invalid } from './composition-fields';
import { draftFileMime, draftFileName, fileOperationProof, fileScope, uploadDraftFileBytes } from './draft-files';
import { nextDraftTime } from './draft-version';
import { cleanupKeyHasEntityScope } from './r2-cleanup';

const sha = (v:string|Uint8Array) => createHash('sha256').update(v).digest('hex');
const fileId = /^[A-Za-z0-9:._-]{1,256}$/u;
const copyPin = /^fc1\.[0-9a-f]{64}$/u;
const encode = (v:unknown) => new TextEncoder().encode(JSON.stringify(v));
type Pin = { id:string;filename:string;contentType:string;size:number;sha256:string };
type CopySource = { target:CollectionTarget;revision:string;attachment:Pin;copyRevision:string };

function unavailable(): never {
  throw new ApiError(503,'COMPOSITION_UNAVAILABLE','当前版本不支持转发附件复制。',undefined,undefined,false);
}
function unsupported(): never {
  throw new ApiError(415,'UNSUPPORTED_ATTACHMENT','此附件类型不支持复制。');
}
async function requireStorage(env: CloudflareEnv) {
  if (!await hasFileStorage(env.DB) || !await hasCompositionStorage(env.DB)) unavailable();
}
function ordinarySource(t: CollectionTarget) {
  return (t.entityKind==='inbound' && t.folder==='inbox') || (t.entityKind==='message' && t.folder==='sent');
}
function pin(value: unknown): Pin {
  if (!exact(value,['id','filename','contentType','size','sha256']) || typeof value.id!=='string' || !fileId.test(value.id)
    || !draftFileName(value.filename) || !draftFileMime(value.contentType) || typeof value.size!=='number'
    || !Number.isSafeInteger(value.size) || value.size<0 || value.size>fileLimit || !digest(value.sha256)) invalid();
  return { id:value.id,filename:value.filename,contentType:value.contentType,size:value.size,sha256:value.sha256 };
}
function samePin(a: Pin,b: Pin) {
  return a.id===b.id && a.filename===b.filename && a.contentType===b.contentType && a.size===b.size && a.sha256===b.sha256;
}

export async function copyScope(event: RequestEvent) {
  const h=event.request.headers;
  if (event.request.method!=='POST' || event.url.search || ['content-encoding','range','if-range','if-match','if-none-match',
    'if-modified-since','if-unmodified-since','x-attachment-revision','x-attachment-sha256','x-inbox-revision','x-search-proof',
    'x-flaremail-sha256','x-trash-revision','x-draft-request-sha256','x-composition-operation-id','x-composition-request-sha256']
    .some(k=>h.has(k))) invalid();
  const scope=await fileScope(event);
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(h.get('content-type')??'')) {
    throw new ApiError(415,'UNSUPPORTED_MEDIA_TYPE','请求正文必须使用 UTF-8 JSON。');
  }
  const bytes=await readJsonBytes(event,{maxBytes:16*1024});
  if ((h.has('content-length') && Number(h.get('content-length'))!==bytes.length)
    || (bytes[0]===0xef && bytes[1]===0xbb && bytes[2]===0xbf)) invalid();
  return { ...scope,bytes };
}

// Only one original file, bound by current typed source and a fresh object
// version. No raw message or body object is fetched by this reader.
async function observeOriginal(env:CloudflareEnv,a:Actor,t:CollectionTarget,revision:string,id:string) {
  if (!ordinarySource(t)) invalid();
  const bucket=env.BUCKET;
  if (!bucket) unavailable();
  const source=await loadComposition(env,a,t);
  const {row,files}=source;
  if (source.revision!==revision || row.archivedAt!==null) conflict();
  const f=files.find(file=>file.id===id);
  const inbound=t.entityKind==='inbound';
  if (!f || f.shared || f.retiring!==null || f.state!=='ready' || f.inline!==0 || f.cid!==null || f.disposition!=='attachment'
    || !draftFileName(f.filename) || !draftFileMime(f.mime) || !Number.isSafeInteger(f.size) || f.size<0 || f.size>fileLimit
    || !digest(f.sha256) || !f.key.startsWith(inbound?'inbound/':'outbound/v1/')
    || !cleanupKeyHasEntityScope(f.key,row.entityId,f.id)
    || (inbound && !f.key.endsWith('/'+encodeURIComponent(f.filename)))) conflict();
  const text=f.mime==='text/plain' && /\.txt$/iu.test(f.filename) && f.size<=256*1024;
  if (!text && !ordinaryFileType(f.filename,f.mime)) unsupported();
  const attachment={id:f.id,filename:f.filename,contentType:f.mime,size:f.size,sha256:f.sha256};
  const checked=(o:R2Object) => {
    const meta=o.customMetadata;
    if (o.key!==f.key || !o.version?.trim() || o.size!==f.size || !o.checksums?.sha256
      || Buffer.from(o.checksums.sha256).toString('hex')!==f.sha256 || meta?.attachmentId!==f.id
      || o.httpMetadata?.contentType!==f.mime || o.httpMetadata.contentEncoding!==undefined) conflict();
    if (inbound) {
      if (meta.messageId!==row.entityId || meta.sha256!==f.sha256 || meta.lifecycle!==undefined) conflict();
    } else if (meta.lifecycle!=='draft' || (meta.messageId!==undefined && meta.messageId!==row.entityId)
      || (meta.sha256!==undefined && meta.sha256!==f.sha256)) conflict();
    return o.version;
  };
  const head=async()=>{
    const o=await bucket.head(f.key).catch(conflict);
    if (!o) conflict();
    return checked(o);
  };
  const version=await head();
  const copyRevision='fc1.'+sha(JSON.stringify(['forward-file-copy-v1',a.userId,t.entityKind,t.id,t.folder,t.addressId,t.domainId,
    revision,f.id,f.filename,f.mime,f.size,f.sha256,f.key,version]));
  const recheckObject=async()=>{if (await head()!==version) conflict();};
  const recheck=async()=>{
    await recheckObject();
    await requireStorage(env);
    await source.recheck();
    await requireStorage(env);
  };
  const read=async()=>{
    await recheck();
    const o=await bucket.get(f.key).catch(conflict);
    if (!o) conflict();
    try { if (checked(o)!==version) conflict(); }
    catch (error) { await o.body.cancel().catch(()=>{}); throw error; }
    const bytes=await readVerified(o,f.size,f.sha256);
    if (text) {
      let decoded:string;
      try { decoded=new TextDecoder('utf-8',{fatal:true}).decode(bytes); }
      catch { unsupported(); }
      if (decoded.includes('\0')) unsupported();
    } else checkSignature(f.mime,bytes);
    await recheck();
    return bytes;
  };
  return {row,attachment,copyRevision,recheck,recheckObject,read};
}

export async function selectCopySource(env:CloudflareEnv,a:Actor,bytes:Uint8Array) {
  const {t,input}=parseComposition(a,bytes,['revision','attachmentId']);
  if (!digest(input.revision) || typeof input.attachmentId!=='string' || !fileId.test(input.attachmentId)) invalid();
  const source=await observeOriginal(env,a,t,input.revision,input.attachmentId);
  await source.recheck();
  return {version:1,ownerUserId:a.userId,target:t,revision:input.revision,
    attachment:source.attachment,copyRevision:source.copyRevision};
}

function parseSource(a:Actor,value:unknown):CopySource {
  if (!exact(value,['target','revision','attachment','copyRevision']) || !digest(value.revision)
    || typeof value.copyRevision!=='string' || !copyPin.test(value.copyRevision)) invalid();
  const {t}=parseComposition(a,encode({ownerUserId:a.userId,target:value.target}),[]);
  if (!ordinarySource(t)) invalid();
  return {target:t,revision:value.revision,attachment:pin(value.attachment),copyRevision:value.copyRevision};
}

export async function copyDraftFile(env:CloudflareEnv,a:Actor,bytes:Uint8Array) {
  const {t,input}=parseComposition(a,bytes,['revision','expectedUpdatedAt','bodyRevision','attachmentRevision','attachments',
    'source','operationId','confirm']);
  const {revision,expectedUpdatedAt,bodyRevision,attachmentRevision,attachments,operationId}=input;
  if (t.entityKind!=='draft' || !digest(revision) || typeof expectedUpdatedAt!=='string' || typeof operationId!=='string'
    || (bodyRevision!==null && !identifier(bodyRevision)) || typeof attachmentRevision!=='number'
    || !Number.isSafeInteger(attachmentRevision) || attachmentRevision<0 || attachmentRevision>=Number.MAX_SAFE_INTEGER
    || !Array.isArray(attachments) || attachments.length>countLimit || input.confirm!==true) invalid();
  const ordered=attachments.map(pin);
  if (new Set(ordered.map(f=>f.id)).size!==ordered.length) invalid();
  const original=parseSource(a,input.source);
  if (original.target.addressId!==t.addressId || original.target.domainId!==t.domainId) conflict();
  // Binary file requests begin with a four-byte (zero-prefixed) metadata length,
  // which cannot be an accepted UTF-8 JSON object. The exact raw JSON digest is
  // thus disjoint from binary upload/rename/remove, despite the shared ledger.
  const edit={operationId,requestSha256:sha(bytes),expiresAt:expiry(operationId)};
  const lookup=()=>fileOperationProof(env.DB,a,t.id,edit.operationId,edit.requestSha256,true);
  const prior=await lookup();
  if (prior) return prior;
  let reservedHere=false;
  try {
    await requireUnreservedDraft(env.DB,a.userId,t.id);
    const destination=await loadComposition(env,a,t);
    const {row,files,recheckObjects}=destination;
    if (destination.revision!==revision || row.updatedAt!==expectedUpdatedAt || row.bodyId!==bodyRevision
      || row.attachmentRevision!==attachmentRevision || row.attachmentRevision===null || files.length!==ordered.length
      || files.some((f,i)=>!samePin(ordered[i]!,{id:f.id,filename:f.filename,contentType:f.mime,size:f.size,sha256:f.sha256}))) conflict();
    const source=await observeOriginal(env,a,original.target,original.revision,original.attachment.id);
    if (!samePin(source.attachment,original.attachment) || source.copyRevision!==original.copyRevision) conflict();
    const selected=source.attachment;
    if (files.length>=countLimit || files.reduce((sum,f)=>sum+f.size,selected.size)>totalLimit) conflict();
    const last=files.at(-1)?.created;
    if (last && !Number.isFinite(Date.parse(last))) conflict();
    const time=nextDraftTime(last && Date.parse(last)>Date.parse(row.updatedAt)?last:row.updatedAt);
    if (last && last>=time) conflict();
    const bucket=env.BUCKET;
    if (!bucket) unknown();
    const payload=await source.read();
    await destination.recheck();
    await source.recheck();
    const id=crypto.randomUUID();
    const e:FileEdit={...edit,time,cleanup:new Date(Date.now()+86400000).toISOString(),action:'add',id,key:attachmentKey(id),
      filename:selected.filename,contentType:selected.contentType,size:selected.size,sha256:selected.sha256};
    const reserved=await reserveFile(env.DB,a,row,e,source.row);
    if (!reserved || reserved===row.snapshot) unknown();
    reservedHere=true;
    const checkDestination=(o:R2Object,version:string)=>{
      if (o.key!==e.key || o.version!==version || o.size!==e.size || !o.checksums?.sha256
        || Buffer.from(o.checksums.sha256).toString('hex')!==e.sha256 || o.customMetadata?.attachmentId!==id
        || o.customMetadata.lifecycle!=='draft' || o.customMetadata.messageId!==undefined
        || o.customMetadata.sha256!==undefined || o.httpMetadata?.contentType!==e.contentType
        || o.httpMetadata.contentEncoding!==undefined) conflict();
    };
    const version=await uploadDraftFileBytes(bucket,e,payload,checkDestination);
    await source.recheck();
    await recheckObjects();
    await source.recheckObject();
    const head=await bucket.head(e.key).catch(conflict);
    if (!head) conflict();
    checkDestination(head,version);
    await requireStorage(env);
    // Both exact D1 source and destination guards run inside the final
    // reference activation + receipt transaction. Never delete on ambiguity.
    await commitFile(env.DB,a,row,e,reserved,source.row);
  } catch (error) {
    const winner=await fileOperationProof(env.DB,a,t.id,edit.operationId,edit.requestSha256,draftGuardFailed(error) && !reservedHere);
    if (winner) return winner;
    if (error instanceof ApiError) throw error;
    if (draftGuardFailed(error)) conflict();
    unknown();
  }
  return await lookup() ?? unknown();
}
