// Strict Web protocol adapter used by the reviewed composer.
// This module never calls a legacy sender.
import { ClientApiError, fetchApiResponse } from './api';
import { isValidMailboxEmail, type MailAddress } from '$lib/domain/mail/addresses';
import { MAIL_LIMITS } from '$lib/domain/mail/validation';

const modePath='/api/workspace/send-mode', selectionPath='/api/workspace/composition/v1/selection';
const realPath='/api/workspace/composition/v2/send', preflightPath=realPath+'/preflight';
const replyPaths=new Set([selectionPath,'/api/workspace/composition/v1/reply/availability','/api/workspace/composition/v1/reply/historical/availability','/api/workspace/composition/v1/preview','/api/workspace/composition/v1/reply/historical/preview','/api/workspace/composition/v1/create/from-source','/api/workspace/composition/v1/create']);
const activeReplyDraft=/^\/api\/workspace\/drafts\/[0-9a-f-]{36}\?active=1$/u;
const activeTypedDraft=/^\/api\/workspace\/drafts\/(?!\.{1,2}\?)(?![eE][mM][aA][iI][lL]:)[A-Za-z0-9:._-]{1,128}\?active=1$/u;
type Requester=(path:string,init?:RequestInit)=>Promise<unknown>;
const request:Requester=(path,init)=>strictRequest(path,init);
const noCache={cache:'no-store',credentials:'same-origin',redirect:'error'} as const;
const json=(body:string):RequestInit=>({...noCache,method:'POST',headers:{'content-type':'application/json'},body});
const encoder=new TextEncoder();
const length=(s:string)=>encoder.encode(s).length;
const hash=async(s:string)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(s))),b=>b.toString(16).padStart(2,'0')).join('');
const isRecord=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
function exact(v:unknown,keys:readonly string[]):v is Record<string,unknown>{
  return isRecord(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
}
const saneRequestId=(v:unknown):v is string=>typeof v==='string'&&v.length<=128&&/^[A-Za-z0-9._:-]{1,128}$/u.exec(v)?.[0]===v;
function malformed(status:number):never{throw new ClientApiError(status,'INVALID_RESPONSE','无法验证服务器响应，只能检查原操作。');}
function cancelResponse(r:Response){if(r.body&&!r.body.locked)void r.body.cancel().catch(()=>{});}

// Mode, capability, submit and receipt have small responses. A typed selection
// or preflight can contain up to 1 MiB text, escaped in JSON, and bounded notes/
// attachments; 8 MiB is sufficient for the exact contracted response.
async function boundedEnvelope(path:string,init:RequestInit|undefined,response:Response){
  const cap=path===selectionPath||(path===preflightPath&&init?.method==='POST')||path==='/api/workspace/composition/v1/preview'||path==='/api/workspace/composition/v1/reply/historical/preview'||activeTypedDraft.test(path)?8*1024*1024:64*1024;
  const type=response.headers.get('content-type')??'';
  const declared=response.headers.get('content-length');
  if(response.redirected||response.status===206||response.headers.has('content-range')||!response.body
    ||!/^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/iu.test(type)
    ||(declared!==null&&(!/^(0|[1-9][0-9]*)$/u.test(declared)||Number(declared)>cap))){
    cancelResponse(response);malformed(response.status);
  }
  const reader=response.body.getReader();const buffer=new Uint8Array(cap);let n=0,complete=false;
  try{
    while(true){
      const {value,done}=await reader.read();if(done){complete=true;break;}
      if(!value||!value.byteLength||n+value.byteLength>cap)malformed(response.status);
      buffer.set(value,n);n+=value.byteLength;
    }
  }finally{
    if(!complete)void reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
  const raw=buffer.subarray(0,n);
  if(n===0||(raw[0]===0xef&&raw[1]===0xbb&&raw[2]===0xbf))malformed(response.status);
  let decoded:string,payload:unknown;
  try{decoded=new TextDecoder('utf-8',{fatal:true}).decode(raw);payload=JSON.parse(decoded);}catch{malformed(response.status);}
  // JSON.parse silently discards duplicate members. For syntactically valid
  // JSON every unquoted colon is an object key separator. Compare all lexical
  // separators with the resulting object keys (including escaped duplicates).
  let keys=0,quoted=false;
  for(let i=0;i<decoded.length;i++){
    const c=decoded.charCodeAt(i);
    if(quoted&&c===92){i++;continue;}
    if(c===34){quoted=!quoted;continue;}
    if(!quoted&&c===58&&++keys>20000)malformed(response.status);
  }
  let objectKeys=0,visited=0;
  const pending:unknown[]=[payload];
  while(pending.length){
    const v=pending.pop();
    if(++visited>40000)malformed(response.status);
    if(Array.isArray(v)){if(pending.length+v.length>40000)malformed(response.status);for(const child of v)pending.push(child);}
    else if(isRecord(v)){const vals=Object.values(v);objectKeys+=vals.length;if(objectKeys>keys)malformed(response.status);for(const child of vals)pending.push(child);}
  }
  if(objectKeys!==keys)malformed(response.status);
  return payload;
}

/** The V2 endpoints use the exact standard API envelope. Generic requestJson
 * accepts legacy/unwrapped envelopes and therefore cannot authorize a terminal
 * receipt or legacy fallback. Keep the shared auth-expiry and AJAX handling. */
async function strictRequest(path:string,init?:RequestInit):Promise<unknown>{
  const response=await fetchApiResponse(path,init);
  const payload=await boundedEnvelope(path,init,response);
  if(!response.ok){
    if(exact(payload,['ok','error','requestId'])&&payload.ok===false&&saneRequestId(payload.requestId)
      &&isRecord(payload.error)&&typeof payload.error.code==='string'&&/^[A-Z0-9_]{1,80}$/u.test(payload.error.code)){
      // Only the safe protocol error code is actionable. Never display arbitrary
      // server/proxy/provider response text as part of the send review.
      throw new ClientApiError(response.status,payload.error.code,'发送操作暂不可用，请检查当前状态。',payload.requestId);
    }
    malformed(response.status);
  }
  if(response.status<200||response.status>=300||!exact(payload,['ok','data','requestId'])||payload.ok!==true
    ||!isRecord(payload.data)||!saneRequestId(payload.requestId))malformed(response.status);
  const header=response.headers.get('x-request-id');
  if(header!==null&&header!==payload.requestId)malformed(response.status);
  return payload.data;
}

/** Reuse the same strict bounded envelope for the narrow typed source reply
 * endpoints. Never accept caller-provided external URLs or redirect policies. */
export function requestWebReply(path:string,init?:RequestInit){
  const method=init?.method??'GET';
  const lineage=(path==='/api/workspace/composition/v2/draft-lineage'&&method==='POST')||(path==='/api/workspace/composition/v2/create/operation'&&method==='GET');
  if(!lineage&&!replyPaths.has(path)&&!activeReplyDraft.test(path))throw new ClientApiError(400,'WEB_REPLY_REVIEW_REQUIRED','Invalid reply operation.');
  return strictRequest(path,{...init,...noCache});
}

// Typed draft writes and their read-only receipts have separate exact path/
// method allowlists. No generic fetch or legacy save is reachable here.
const typedDraftRoot='/api/workspace/composition/v1';
export function requestWebTypedDraft(path:string,init?:RequestInit){
  const method=init?.method??'GET';
  const allowed=(path===selectionPath&&method==='POST')||
    (path==='/api/workspace/composition/v2/draft-lineage'&&method==='POST')||
    (path==='/api/workspace/composition/v2/create/operation'&&method==='GET')||
    ((path===typedDraftRoot+'/preview'||path===typedDraftRoot+'/create/from-source')&&method==='POST')||
    ((path===typedDraftRoot+'/attachments/copy/selection'||path===typedDraftRoot+'/attachments/copy')&&method==='POST')||
    ((path===typedDraftRoot+'/attachments/recovery/selection'||path===typedDraftRoot+'/attachments/recovery/abandon')&&method==='POST'&&typeof init?.body==='string'&&length(init.body)<=8192&&new Headers(init.headers).get('content-type')==='application/json')||
    (path===typedDraftRoot+'/attachments'&&method==='POST'&&init?.body instanceof ArrayBuffer&&init.body.byteLength>=4&&init.body.byteLength<=4+16*1024+8*1024*1024&&new Headers(init.headers).get('content-type')==='application/octet-stream')||
    (method==='GET'&&/^\/api\/workspace\/composition\/v1\/attachments\?entityKind=draft&folder=drafts&id=(?!\.{1,2}$)(?![eE][mM][aA][iI][lL]:)[A-Za-z0-9:._-]{1,128}$/u.exec(path)?.[0]===path)||
    (path===typedDraftRoot+'/create/senders'&&method==='GET')||
    (path===typedDraftRoot+'/create'&&(method==='POST'||method==='GET'))||
    (path===typedDraftRoot&&method==='PATCH')||
    (method==='GET'&&/^\/api\/workspace\/composition\/v1\?entityKind=draft&folder=drafts&id=(?!\.{1,2}$)(?![eE][mM][aA][iI][lL]:)[A-Za-z0-9:._-]{1,128}$/u.exec(path)?.[0]===path)||
    (method==='GET'&&activeTypedDraft.exec(path)?.[0]===path);
  if(!allowed)throw new ClientApiError(400,'WEB_TYPED_DRAFT_REQUIRED','Invalid typed draft operation.');
  return strictRequest(path,{...init,...noCache});
}

const id=(v:unknown):v is string=>typeof v==='string'&&/^[A-Za-z0-9:._-]{1,256}$/u.exec(v)?.[0]===v&&!/^email:/iu.test(v);
const sha=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{64}$/u.test(v)&&v.length===64;
const op=(v:unknown):v is string=>typeof v==='string'&&v.length===44&&/^real-v1\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(v);
const uuid=(v:unknown):v is string=>typeof v==='string'&&v.length===36&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(v);
const iso=(v:unknown):v is string=>typeof v==='string'&&/^[0-9]{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(v)&&Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v;
const count=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
function invalid():never{throw new ClientApiError(409,'WEB_REAL_SEND_REVIEW_REQUIRED','发送内容无法安全确认，请检查当前草稿。');}
function unavailable():never{throw new ClientApiError(503,'REAL_SEND_UNAVAILABLE','当前发送能力不可用，草稿仍保留。');}
function lookupRequired():never{throw new ClientApiError(409,'WEB_REAL_SEND_LOOKUP_REQUIRED','已有待核对的发送操作，只能查询原操作。');}
function same(a:unknown,b:unknown):boolean{
  if(a===b)return true;
  if(Array.isArray(a)||Array.isArray(b))return Array.isArray(a)&&Array.isArray(b)&&a.length===b.length&&a.every((v,i)=>same(v,b[i]));
  if(isRecord(a)&&isRecord(b))return Object.keys(a).length===Object.keys(b).length&&Object.keys(a).every(k=>Object.hasOwn(b,k)&&same(a[k],b[k]));
  return false;
}
function mailbox(v:unknown):v is MailAddress {
  return exact(v,['name','email'])&&typeof v.name==='string'&&v.name.trim()===v.name
    &&v.name.length<=MAIL_LIMITS.name&&!/[\p{Cc}\p{Cf}\p{Cs}]/u.test(v.name)
    &&typeof v.email==='string'&&v.email.toLowerCase()===v.email&&v.email.trim()===v.email&&isValidMailboxEmail(v.email);
}
function list(v:unknown):v is MailAddress[]{return Array.isArray(v)&&v.length<=MAIL_LIMITS.recipients&&v.every(mailbox);}
function allRecipients(to:MailAddress[],cc:MailAddress[],bcc:MailAddress[]){
  const all=[...to,...cc,...bcc];
  return !!to.length&&all.length<=MAIL_LIMITS.recipients&&new Set(all.map(a=>a.email)).size===all.length;
}
const cleanText=(v:unknown,max:number):v is string=>typeof v==='string'&&!/[\0\p{Cs}]/u.test(v)&&length(v)<=max;
const rfc=(v:unknown):v is string=>typeof v==='string'&&v.length<=998
  &&/^<[a-z0-9_+%!-]+(?:\.[a-z0-9_+%!-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)*>$/u.exec(v)?.[0]===v;
function validThread(parent:unknown,refs:unknown,current?:string){
  if(parent===null)return refs===null;
  if(!rfc(parent)||typeof refs!=='string'||length(refs)>8192)return false;
  const chain=refs.split(' ');
  return chain.at(-1)===parent&&chain.every(rfc)&&new Set(chain).size===chain.length&&(!current||!chain.includes(current));
}

export type WebSendMode=Readonly<{version:1;ownerUserId:string;schemaVersion:number;mode:'legacy'|'real-v2'}>;
function parseMode(value:unknown):WebSendMode{
  if(!exact(value,['version','ownerUserId','schemaVersion','mode'])||value.version!==1||!id(value.ownerUserId)
    ||!count(value.schemaVersion)||value.schemaVersion<42||value.schemaVersion>56
    ||value.mode!==(value.schemaVersion>=53?'real-v2':'legacy'))return unavailable();
  return Object.freeze({version:1,ownerUserId:value.ownerUserId,schemaVersion:value.schemaVersion,mode:value.schemaVersion>=53?'real-v2':'legacy'});
}
export function validateWebSendMode(mode:unknown):WebSendMode{return parseMode(mode);}

/** No fallback from a missing endpoint, disabled V2, auth or network error. */
export async function probeWebSendMode(api:Requester=request){return parseMode(await api(modePath,{...noCache,method:'GET'}));}
async function requireRealCapability(api:Requester){
  const v=await api(preflightPath,{...noCache,method:'GET'});
  if(!exact(v,['version','action','simulation','available'])||v.version!==2||v.action!=='real-send'
    ||v.simulation!==false||v.available!==true)unavailable();
}

/** Typed editing and the send lane share the exact supported schema-mode
 * contract, without asserting that the real-send capability is enabled. */
export function requireWebModernDraftMode(mode:WebSendMode):WebSendMode{
  const m=parseMode(mode);if(m.mode!=='real-v2')unavailable();return m;
}

/** Check the dedicated capability before any preparatory draft write. */
export async function ensureWebRealCapability(mode:WebSendMode,api:Requester=request){
  if(parseMode(mode).mode!=='real-v2')unavailable();
  await requireRealCapability(api);
}

export type WebSendTarget=Readonly<{entityKind:'draft';id:string;folder:'drafts';addressId:string;domainId:string}>;
type FilePin={id:string;filename:string;contentType:string;size:number;sha256:string};
function file(v:unknown):v is FilePin{
  return exact(v,['id','filename','contentType','size','sha256'])&&id(v.id)&&cleanText(v.filename,255)&&!!v.filename&&!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(v.filename)
    &&typeof v.contentType==='string'&&v.contentType.length<=127&&/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.exec(v.contentType)?.[0]===v.contentType
    &&count(v.size)&&v.size<=8*1024*1024&&sha(v.sha256);
}
function files(v:unknown):v is FilePin[]{return Array.isArray(v)&&v.length<=10&&v.every(file)&&new Set(v.map(f=>f.id)).size===v.length;}
function validTarget(v:unknown):v is WebSendTarget{
  return exact(v,['entityKind','id','folder','addressId','domainId'])&&v.entityKind==='draft'&&v.folder==='drafts'
    &&id(v.id)&&id(v.addressId)&&id(v.domainId);
}
/** Callers must supply the *already saved* explicit editor snapshot, never
 * silently persist edited roles, infer recipients or create a V2 draft here.
 * Verified-source provenance comes from the later reviewed typed Web source
 * flow. Unverified source and rich HTML remain ineligible; no downgrade. */
export type VisibleWebDraft={
  ownerUserId:string;target:WebSendTarget;expectedUpdatedAt:string;bodyRevision:string|null;
  attachmentRevision:number;from:MailAddress;to:MailAddress[];cc:MailAddress[];bcc:MailAddress[];replyTo:MailAddress[];
  subject:string;body:string;html?:string;attachments:FilePin[];
  sourceAuthority:'manual-compose'|'verified-source'|'unverified-source';
  inReplyTo:string|null;references:string|null;
};
function copyDraft(d:VisibleWebDraft):VisibleWebDraft{
  if(!id(d.ownerUserId)||!validTarget(d.target)||!iso(d.expectedUpdatedAt)||(d.bodyRevision!==null&&!id(d.bodyRevision))
    ||!count(d.attachmentRevision)||!mailbox(d.from)||!list(d.to)||!list(d.cc)||!list(d.bcc)||!allRecipients(d.to,d.cc,d.bcc)
    ||!list(d.replyTo)||d.replyTo.length>1||!cleanText(d.subject,MAIL_LIMITS.subject)||!d.subject.trim()
    ||/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(d.subject)
    ||!cleanText(d.body,1024*1024)||!d.body.trim()||!files(d.attachments)||!validThread(d.inReplyTo,d.references)
    ||(d.sourceAuthority!=='manual-compose'&&d.sourceAuthority!=='verified-source')
    ||(d.sourceAuthority==='manual-compose'&&(d.inReplyTo!==null||d.references!==null))
    ||(d.html!==undefined&&(typeof d.html!=='string'||d.html.trim()!=='')))invalid();
  return {ownerUserId:d.ownerUserId,target:{...d.target},expectedUpdatedAt:d.expectedUpdatedAt,bodyRevision:d.bodyRevision,
    attachmentRevision:d.attachmentRevision,from:{...d.from},to:d.to.map(v=>({...v})),cc:d.cc.map(v=>({...v})),bcc:d.bcc.map(v=>({...v})),
    replyTo:d.replyTo.map(v=>({...v})),subject:d.subject,body:d.body,attachments:d.attachments.map(f=>({...f})),
    sourceAuthority:d.sourceAuthority,inReplyTo:d.inReplyTo,references:d.references};
}
type Selection={revision:string;attachments:FilePin[]};
async function selectSaved(d:VisibleWebDraft,api:Requester):Promise<Selection>{
  const s=await api(selectionPath,json(JSON.stringify({ownerUserId:d.ownerUserId,target:d.target})));
  if(!exact(s,['version','ownerUserId','target','revision','subject','archivedAt','from','options','to','cc','replyTo','hasBcc','body','updatedAt','bodyRevision','attachmentRevision','attachments'])
    ||s.version!==1||s.ownerUserId!==d.ownerUserId||!validTarget(s.target)||!same(s.target,d.target)||!sha(s.revision)||s.archivedAt!==null
    ||!exact(s.from,['name','email','addressId','domainId','canSend','canReceive'])
    ||s.from.name!==d.from.name||s.from.email!==d.from.email||s.from.addressId!==d.target.addressId||s.from.domainId!==d.target.domainId
    ||s.from.canSend!==true||typeof s.from.canReceive!=='boolean'||!Array.isArray(s.options)||s.options.length>100
    ||!list(s.to)||!same(s.to,d.to)||!list(s.cc)||!same(s.cc,d.cc)||!list(s.replyTo)||!same(s.replyTo,d.replyTo)
    ||s.hasBcc!==(d.bcc.length>0)||s.subject!==d.subject||s.body!==d.body
    ||s.updatedAt!==d.expectedUpdatedAt||s.bodyRevision!==d.bodyRevision||s.attachmentRevision!==d.attachmentRevision
    ||!files(s.attachments)||!same(s.attachments,d.attachments))invalid();
  return {revision:s.revision,attachments:s.attachments.map(f=>({...f}))};
}

/** Verify an incomplete existing saved snapshot before editing it. Selection
 * binds its owner, identity, body and visible recipient roles; no send grant. */
export async function verifyWebSavedDraft(mode:WebSendMode,d:VisibleWebDraft,api:Requester=request){
  const m=parseMode(mode);
  if(m.mode!=='real-v2'||m.ownerUserId!==d.ownerUserId)unavailable();
  await selectSaved(d,api);
}

export type WebRealPreview=Readonly<{
  version:2;simulation:false;entityKind:'draft';folder:'drafts';ownerUserId:string;operationId:string;id:string;
  addressId:string;domainId:string;revision:string;identityRevision:string;from:MailAddress;to:MailAddress[];cc:MailAddress[];
  replyTo:MailAddress[];subject:string;text:string;messageId:string;inReplyTo:string|null;references:string|null;
  attachments:FilePin[];bccCount:number;payloadSha256:string;objectPinsSha256:string;previewSha256:string;
}>;
const previewKeys=['version','simulation','entityKind','folder','ownerUserId','operationId','id','addressId','domainId','revision','identityRevision',
  'from','to','cc','replyTo','subject','text','messageId','inReplyTo','references','attachments','bccCount','payloadSha256','objectPinsSha256','previewSha256'] as const;
export async function webRealPreviewDigest(p:WebRealPreview,bcc:MailAddress[]){
  const addresses=(v:MailAddress[])=>[String(v.length),...v.flatMap(a=>[a.name,a.email])];
  const fields=['flaremail-confirmed-real-v2',p.ownerUserId,p.operationId,'draft',p.id,'drafts',p.addressId,p.domainId,p.revision,
    p.identityRevision,p.from.name,p.from.email,...addresses(p.to),...addresses(p.cc),...addresses(bcc),...addresses(p.replyTo),
    p.subject,p.text,p.messageId,p.inReplyTo,p.references,String(p.attachments.length),
    ...p.attachments.flatMap(f=>[f.id,f.filename,f.contentType,String(f.size),f.sha256]),p.payloadSha256,p.objectPinsSha256];
  return hash(fields.map(v=>v===null?'-:':length(v)+':'+v).join(''));
}
async function parsePreview(v:unknown,d:VisibleWebDraft,s:Selection,operationId:string):Promise<WebRealPreview>{
  if(!exact(v,previewKeys)||v.version!==2||v.simulation!==false||v.entityKind!=='draft'||v.folder!=='drafts'
    ||v.ownerUserId!==d.ownerUserId||v.operationId!==operationId||v.id!==d.target.id||v.addressId!==d.target.addressId
    ||v.domainId!==d.target.domainId||v.revision!==s.revision||!sha(v.identityRevision)||!sha(v.payloadSha256)
    ||!sha(v.objectPinsSha256)||!sha(v.previewSha256)||!mailbox(v.from)||!same(v.from,d.from)
    ||!list(v.to)||!same(v.to,d.to)||!list(v.cc)||!same(v.cc,d.cc)||!list(v.replyTo)||!same(v.replyTo,d.replyTo)
    ||v.bccCount!==d.bcc.length||v.subject!==d.subject.trim()||!cleanText(v.text,1024*1024)
    ||!(v.text===d.body.trim()||v.text.startsWith(d.body.trim()+'\n\n'))
    ||v.messageId!=='<'+operationId+'@'+d.from.email.split('@')[1]+'>'||!rfc(v.messageId)
    ||v.inReplyTo!==d.inReplyTo||v.references!==d.references||!validThread(v.inReplyTo,v.references,v.messageId)
    ||!files(v.attachments)||!same(v.attachments,s.attachments))invalid();
  const preview=deepFreeze(structuredClone(v)) as unknown as WebRealPreview;
  if(await webRealPreviewDigest(preview,d.bcc)!==preview.previewSha256)invalid();
  return preview;
}
function deepFreeze<T>(value:T):T{
  if(value!==null&&typeof value==='object'&&!Object.isFrozen(value)){
    for(const child of Object.values(value))deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export type WebLookupProof=Readonly<{version:2;ownerUserId:string;draftId:string;operationId:string;requestSha256:string;previewSha256:string}>;
function proof(v:unknown):v is WebLookupProof{
  return exact(v,['version','ownerUserId','draftId','operationId','requestSha256','previewSha256'])&&v.version===2
    &&id(v.ownerUserId)&&id(v.draftId)&&op(v.operationId)&&sha(v.requestSha256)&&sha(v.previewSha256);
}
export type WebRealReview=Readonly<{preview:WebRealPreview;visibleBcc:readonly MailAddress[]}>;
const liveReviews=new WeakMap<WebRealReview,{bytes:string;proof:WebLookupProof}>();
export async function prepareWebRealReview(mode:WebSendMode,input:VisibleWebDraft,api:Requester=request):Promise<WebRealReview>{
  const m=parseMode(mode),d=copyDraft(input);
  if(m.mode!=='real-v2'||m.ownerUserId!==d.ownerUserId)unavailable();
  await requireRealCapability(api);
  const s=await selectSaved(d,api),operationId='real-v1.'+crypto.randomUUID();
  const command={ownerUserId:d.ownerUserId,target:d.target,operationId,revision:s.revision,expectedUpdatedAt:d.expectedUpdatedAt,
    bodyRevision:d.bodyRevision,attachmentRevision:d.attachmentRevision,attachmentIds:s.attachments.map(f=>f.id),to:d.to,cc:d.cc,bcc:d.bcc};
  const body=JSON.stringify(command);if(length(body)>32768)invalid();
  const response=await api(preflightPath,json(body));
  if(!exact(response,['preview']))invalid();
  const preview=await parsePreview(response.preview,d,s,operationId);
  const bytes=JSON.stringify({...command,previewSha256:preview.previewSha256,confirm:true});
  if(length(bytes)>32768)invalid();
  const review=deepFreeze({preview:structuredClone(preview),visibleBcc:d.bcc});
  liveReviews.set(review,{bytes,proof:Object.freeze({version:2,ownerUserId:d.ownerUserId,draftId:d.target.id,
    operationId,requestSha256:await hash(bytes),previewSha256:preview.previewSha256})});
  return review;
}
export function cancelWebRealReview(review:WebRealReview){liveReviews.delete(review);}

export type WebRealReceipt=Readonly<{
  version:2;action:'real-send';simulation:false;ownerUserId:string;entityKind:'draft';folder:'drafts';id:string;messageId:string|null;
  operationId:string;requestSha256:string;previewSha256:string;outcome:'accepted'|'rejected'|'stopped'|'unknown';
  reservedAt:string;claimedAt:string|null;draftConsumed:boolean;handoffObserved:boolean;observedAt:string|null;reason:string|null;
  remoteStatus:number|null;providerMessageId:string|null;retryAllowed:false;
}>;
const receiptKeys=['version','action','simulation','ownerUserId','entityKind','folder','id','messageId','operationId','requestSha256','previewSha256',
  'outcome','reservedAt','claimedAt','draftConsumed','handoffObserved','observedAt','reason','remoteStatus','providerMessageId','retryAllowed'] as const;
const rejection=['invalid_attachment','missing_required_field','invalid_parameter','missing_required_parameter'];
const stopped=['claim_mismatch','configuration','cancelled','already_used'];
const unknownReasons=['already_attempted','timeout','interrupted','transport','provider_response'];
const observedReceipts=new WeakSet<WebRealReceipt>();
function parseReceipt(response:unknown,p:WebLookupProof):WebRealReceipt{
  if(!proof(p)||!exact(response,['operation'])||!exact(response.operation,receiptKeys))invalid();
  const v=response.operation;
  if(v.version!==2||v.action!=='real-send'||v.simulation!==false||v.ownerUserId!==p.ownerUserId||v.id!==p.draftId
    ||v.entityKind!=='draft'||v.folder!=='drafts'||v.operationId!==p.operationId||v.requestSha256!==p.requestSha256
    ||v.previewSha256!==p.previewSha256||v.retryAllowed!==false||!iso(v.reservedAt)
    ||(v.claimedAt!==null&&v.claimedAt!==v.reservedAt)||v.draftConsumed!==(v.claimedAt!==null)
    ||v.messageId!==(v.draftConsumed?v.id:null)||typeof v.handoffObserved!=='boolean'||(v.handoffObserved&&!v.draftConsumed)
    ||(v.observedAt!==null&&(!iso(v.observedAt)||!v.handoffObserved||v.observedAt<v.reservedAt)))invalid();
  switch(v.outcome){
    case 'accepted':
      if(!v.observedAt||!uuid(v.providerMessageId)||v.reason!==null||![200,201,202].includes(v.remoteStatus as number))invalid();break;
    case 'rejected':
      if(!v.observedAt||v.providerMessageId!==null||typeof v.reason!=='string'||!rejection.includes(v.reason)||v.remoteStatus!==422)invalid();break;
    case 'stopped':
      if(!v.observedAt||v.providerMessageId!==null||typeof v.reason!=='string'||!stopped.includes(v.reason)||v.remoteStatus!==null)invalid();break;
    case 'unknown':
      if(v.providerMessageId!==null||(v.observedAt===null&&(v.reason!==null||v.remoteStatus!==null))
        ||(v.observedAt!==null&&(typeof v.reason!=='string'||!unknownReasons.includes(v.reason)
          ||(v.remoteStatus!==null&&(!count(v.remoteStatus)||v.remoteStatus<100||v.remoteStatus>599)))))invalid();break;
    default:invalid();
  }
  const receipt=Object.freeze({...v}) as WebRealReceipt;
  observedReceipts.add(receipt);
  return receipt;
}
export type WebSendResult=
  |{kind:'terminal';proof:WebLookupProof;receipt:WebRealReceipt}
  |{kind:'lookup-only';proof:WebLookupProof;receipt?:WebRealReceipt};
function toResult(p:WebLookupProof,r:WebRealReceipt):WebSendResult{
  return r.outcome==='unknown'?{kind:'lookup-only',proof:p,receipt:r}:{kind:'terminal',proof:p,receipt:r};
}

// The only durable client record is the minimal lookup proof. Each operation
// gets a distinct key, so competing browser tabs cannot overwrite a different
// operation's proof. The server's immutable draft intent remains the authority.
type StorageLike=Pick<Storage,'length'|'key'|'getItem'|'setItem'|'removeItem'>;
export function webLookupStore(storage:StorageLike){
  const prefix=(owner:string)=>'flaremail:real-send:v2:'+encodeURIComponent(owner)+':';
  const key=(p:WebLookupProof)=>prefix(p.ownerUserId)+encodeURIComponent(p.draftId)+':'+p.operationId;
  const read=(owner:string)=>{
    if(!id(owner)||storage.length>10000)lookupRequired();
    const out:WebLookupProof[]=[];
    const size=storage.length;
    for(let i=0;i<size;i++){
      const k=storage.key(i);if(!k?.startsWith(prefix(owner)))continue;
      const raw=storage.getItem(k);if(!raw||raw.length>2048)lookupRequired();
      let p:unknown;try{p=JSON.parse(raw);}catch{lookupRequired();}
      if(!proof(p)||p.ownerUserId!==owner||key(p)!==k)lookupRequired();
      out.push(Object.freeze(p));
      if(out.length>32)lookupRequired();
    }
    return out;
  };
  return {
    list:read,
    remember(p:WebLookupProof){
      if(!proof(p))invalid();
      const existing=read(p.ownerUserId);
      if(existing.length>=32||existing.some(x=>x.draftId===p.draftId)||storage.getItem(key(p))!==null)return false;
      const raw=JSON.stringify(p);
      storage.setItem(key(p),raw);
      return storage.getItem(key(p))===raw;
    },
    dismissTerminal(p:WebLookupProof,r:WebRealReceipt){
      if(!proof(p)||!observedReceipts.has(r))invalid();
      const terminal=parseReceipt({operation:r},p);
      if(terminal.outcome==='unknown')lookupRequired();
      if(storage.getItem(key(p))===JSON.stringify(p))storage.removeItem(key(p));
    }
  };
}
type ProofStore=Pick<ReturnType<typeof webLookupStore>,'remember'>;

/** Consume the exact reviewed POST once only after the minimal lookup proof
 * is durably recorded. All transport/auth/invalid response failures, including
 * HTTP 4xx, are lookup-only; no retry or fallback. No body is persisted client-side. */
export async function confirmWebRealReview(review:WebRealReview,store:ProofStore,api:Requester=request):Promise<WebSendResult>{
  const entry=liveReviews.get(review);
  if(!entry)lookupRequired();
  liveReviews.delete(review);
  if(!store.remember(entry.proof))lookupRequired();
  try{
    return toResult(entry.proof,parseReceipt(await api(realPath,json(entry.bytes)),entry.proof));
  }catch{return {kind:'lookup-only',proof:entry.proof};}
}
/** User-initiated lookup only; no fallback or repeated POST. Auth must be
 * re-established before a receipt can be read. */
export async function lookupWebRealSend(p:WebLookupProof,api:Requester=request):Promise<WebSendResult>{
  if(!proof(p))invalid();
  const pinned=Object.freeze({...p});
  const query=new URLSearchParams({entityKind:'draft',folder:'drafts',id:pinned.draftId});
  try{
    return toResult(pinned,parseReceipt(await api(realPath+'?'+query,{...noCache,method:'GET',headers:{
      'x-composition-operation-id':pinned.operationId,'x-composition-request-sha256':pinned.requestSha256}}),pinned));
  }catch{return {kind:'lookup-only',proof:pinned};}
}
