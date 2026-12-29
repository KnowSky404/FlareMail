import { createHash } from 'node:crypto';
import { projectBody } from '$lib/server/body';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { claimRealHandoff,claimRealSend,hasStagedRealSendStorage,hasRealSubmissionStorage,hasRealReservationForDraft,realReceipt,reserveRealIntent,reserveRealSentBody,
  verifyRealHandoff,recordRealObservation,type RealIntent,type RealReceipt } from '$lib/server/db/real-send';
import type { Actor } from '$lib/server/db/organization';
import { ApiError } from '$lib/server/http/api';
import { consumeOutboundSend } from '$lib/server/outbound/rate-limit';
import { prepareConfirmedResend,type PreparedConfirmedResend,type ConfirmedResendResult } from '$lib/server/outbound/confirmed-resend';
import type { OutboundMailInput } from '$lib/server/outbound/gateway';
import { freezeConfirmedDraft,sendDigest,type ConfirmedSender } from './confirmed-send';
import { checkCompositionBody,parseComposition,uploadCompositionBody } from './composition';
import { addresses,conflict,digest,invalid,validRecipients } from './composition-fields';
import { startAttemptStatements } from './outbound';
import { serializeMessageForInsert } from './shared';

// Real-v2 kernel. Runtime integration supplies the separately authorized
// transport policy. The frozen adapter payload is never recreated from a receipt.
export type PreparedRealPayload = Readonly<{provider:'resend';idempotencyKey:string;payloadSha256:string}>;
export type PrepareRealPayload<P extends PreparedRealPayload> = (input:OutboundMailInput)=>P;
const sha=(v:string|Uint8Array)=>createHash('sha256').update(v).digest('hex');
const op=(value:unknown):value is string=>typeof value==='string' && value.length===44 &&
  /^real-v1\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);
const id=(value:unknown):value is string=>typeof value==='string' &&
  /^[a-zA-Z0-9:._-]{1,256}$/u.exec(value)?.[0]===value && !/^email:/iu.test(value);
const exactDigest=(v:unknown):v is string=>digest(v)&&v.length===64;

function unknown():never {
  throw new ApiError(503,'REAL_SEND_UNKNOWN','无法确认发送结果，只能查询原操作。',undefined,undefined,false);
}
async function requireStorage(env:CloudflareEnv,lookupOnly=false) {
  if (!await (lookupOnly?hasStagedRealSendStorage:hasRealSubmissionStorage)(env.DB).catch(()=>false))
    throw new ApiError(503,'REAL_SEND_UNAVAILABLE','真实发送存储未启用。',undefined,undefined,false);
}
function command(a:Actor,bytes:Uint8Array,confirm:boolean) {
  if(bytes.length>32768 || (bytes[0]===0xef && bytes[1]===0xbb && bytes[2]===0xbf)) invalid();
  const {input,t}=parseComposition(a,bytes,['operationId','revision','expectedUpdatedAt','bodyRevision','attachmentRevision',
    'attachmentIds','to','cc','bcc',...(confirm?['previewSha256','confirm']:[])]);
  const {operationId,revision,expectedUpdatedAt,bodyRevision,attachmentRevision,attachmentIds}=input;
  if(t.entityKind!=='draft'||t.folder!=='drafts'||!op(operationId)||!id(t.id)||!exactDigest(revision)||typeof expectedUpdatedAt!=='string'||expectedUpdatedAt.length>64||
    (bodyRevision!==null&&!id(bodyRevision))||!Number.isSafeInteger(attachmentRevision)||Number(attachmentRevision)<0||
    !Array.isArray(attachmentIds)||attachmentIds.length>10||attachmentIds.some(x=>!id(x))||
    new Set(attachmentIds).size!==attachmentIds.length||(confirm&&(!exactDigest(input.previewSha256)||input.confirm!==true))) invalid();
  const to=addresses(input.to),cc=addresses(input.cc),bcc=addresses(input.bcc);
  validRecipients(to,cc,bcc);
  // No silent case canonicalization of caller-provided address pins.
  for(const [raw,canonical] of [[input.to,to],[input.cc,cc],[input.bcc,bcc]] as const) {
    if((raw as Array<{name:string;email:string}>).some((v,i)=>v.name!==canonical[i]?.name||v.email!==canonical[i]?.email)) invalid();
  }
  if(!to.length) invalid();
  return {t,operationId,revision,expectedUpdatedAt,bodyRevision,attachmentRevision:attachmentRevision as number,
    attachmentIds:attachmentIds as string[],to,cc,bcc,approved:input.previewSha256};
}
function publicReceipt(r:RealReceipt) {
  return {version:2,action:'real-send' as const,simulation:false,ownerUserId:r.ownerUserId,entityKind:'draft',folder:'drafts',
    id:r.id,messageId:r.claimedAt?r.id:null,operationId:r.operationId,requestSha256:r.requestSha256,previewSha256:r.previewSha256,
    outcome:r.outcome,reservedAt:r.reservedAt,claimedAt:r.claimedAt,draftConsumed:r.claimedAt!==null,
    handoffObserved:r.handoffAt!==null,observedAt:r.observedAt,reason:r.reason,remoteStatus:r.remoteStatus,
    providerMessageId:r.providerMessageId,retryAllowed:false};
}
async function lookup(env:CloudflareEnv,a:Actor,draftId:string,operationId:string,requestSha256:string) {
  const row=await realReceipt(env.DB,a,operationId).catch(unknown);
  if(!row) return null;
  if(row.id!==draftId||row.ownerUserId!==a.userId||row.requestSha256!==requestSha256) conflict();
  return publicReceipt(row);
}
export async function lookupStagedRealSend(env:CloudflareEnv,a:Actor,q:URLSearchParams,h:Headers) {
  await requireStorage(env,true);
  const operationId=h.get('x-composition-operation-id'),sum=h.get('x-composition-request-sha256'),draftId=q.get('id');
  if(!op(operationId)||!exactDigest(sum)||q.size!==3||q.get('entityKind')!=='draft'||q.get('folder')!=='drafts'||!id(draftId)) invalid();
  const receipt=await lookup(env,a,draftId,operationId,sum);
  if(!receipt) throw new ApiError(404,'REAL_SEND_UNCONFIRMED','没有可确认的原操作，不能据此重发。',undefined,undefined,false);
  return receipt;
}
async function frozen<P extends PreparedRealPayload>(env:CloudflareEnv,a:ConfirmedSender,c:ReturnType<typeof command>,prepare:PrepareRealPayload<P>) {
  await requireStorage(env);
  const f=await freezeConfirmedDraft(env,a,c,true);
  let prepared:P;
  try{prepared=prepare(f.payload);}catch{conflict();}
  if(!prepared||!Object.isFrozen(prepared)||prepared.provider!=='resend'||prepared.idempotencyKey!==f.key||!exactDigest(prepared.payloadSha256)) conflict();
  const objectPinsSha256=sha(JSON.stringify(['real-send-object-pins-lineage-v1',f.source.row.lineagePin,f.source.row.bodyId,f.source.row.objectDigest,f.source.row.objectSize,
    f.source.observed,f.source.files.map(x=>[x.id,x.sha256,x.size,x.key,x.mime,x.filename])]));
  const {version:_,simulation:__,previewSha256:___,...preview}=f.preview;
  const payloadSha256=prepared.payloadSha256;
  const previewSha256=sendDigest(preview,c.bcc,{payloadSha256,objectPinsSha256});
  return {...f,prepared,preview:{version:2,simulation:false, ...preview,payloadSha256,objectPinsSha256,previewSha256}};
}
export async function preflightStagedRealSend<P extends PreparedRealPayload>(
  env:CloudflareEnv,a:ConfirmedSender,bytes:Uint8Array,prepare:PrepareRealPayload<P>) {
  await requireStorage(env);
  const c=command(a,bytes,false);
  if(await hasRealReservationForDraft(env.DB,a,c.t.id))conflict();
  return (await frozen(env,a,c,prepare)).preview;
}

// A receipt, even a successfully observed prior claim, never supplies a
// grant. The live grant is held only in this process, from an acknowledged
// fresh D1 claim, and deleted before the single handoff CAS begins.
declare const liveBrand:unique symbol;
export type LiveRealGrant<P extends PreparedRealPayload> = object & {readonly [liveBrand]:P};
type InternalGrant = {
  env:CloudflareEnv;a:ConfirmedSender;intent:RealIntent;prepared:PreparedRealPayload;
  source:Awaited<ReturnType<typeof freezeConfirmedDraft>>['source'];pin:string;
  sent:ReturnType<typeof serializeMessageForInsert>;stage:Parameters<typeof reserveRealSentBody>[5]|null;
  checkObjects:()=>Promise<void>;
};
const live=new WeakMap<object,InternalGrant>();

export async function confirmStagedRealSend<P extends PreparedRealPayload>(
  env:CloudflareEnv,a:ConfirmedSender,bytes:Uint8Array,prepare:PrepareRealPayload<P>,assertExecution?:()=>void) {
  assertExecution?.();
  await requireStorage(env);
  const c=command(a,bytes,true),requestSha256=sha(bytes),{operationId,t}=c;
  const read=()=>lookup(env,a,t.id,operationId,requestSha256);
  const prior=await read();
  if(prior)return {receipt:prior,grant:null};
  let reserving=false;
  try {
    const {source,identity,message,key,object,prepared,preview}=await frozen(env,a,c,prepare);
    if(preview.previewSha256!==c.approved) conflict();
    assertExecution?.();
    const rate=await consumeOutboundSend(env.DB,a.userId);
    if(!rate.allowed)throw new ApiError(429,'REAL_SEND_RATE_LIMITED','已达到发送频率限制。');
    const intent:RealIntent={operationId,requestSha256,previewSha256:preview.previewSha256,payloadSha256:preview.payloadSha256,
      sourceRevision:c.revision,identityRevision:preview.identityRevision,objectPinsSha256:preview.objectPinsSha256,executorSha256:sha(crypto.randomUUID()+crypto.randomUUID()),claimedAt:new Date().toISOString()};
    // The exact same immutable intent is reserved once before any claim
    // attempt. If acknowledgement is lost, do not move or consume the draft.
    await source.recheckObjects();
    assertExecution?.();
    reserving=true;
    const reservation=await reserveRealIntent(env.DB,a,source.row,identity.pin,intent);
    if(!reservation.success)unknown();
    if(reservation.meta?.changes!==1){
      const receipt=await read();
      if(receipt)return {receipt,grant:null};
      reserving=false;
      conflict();
    }
    assertExecution?.();
    const stage=object?{object,cleanup:new Date(Date.now()+86400000).toISOString()}:null;
    let version:string|undefined;
    if(stage){
      const reserved=await reserveRealSentBody(env.DB,a,source.row,identity.pin,intent,stage);
      if(!reserved.success||reserved.meta?.changes!==1) conflict();
      version=await uploadCompositionBody(env,stage.object,message.body,true).catch(conflict);
    }
    const checkObjects=async()=>{await source.recheckObjects();if(stage)await checkCompositionBody(env,stage.object,version,true);};
    await checkObjects();
    await requireStorage(env);
    assertExecution?.();
    const projection=projectBody(message.body);
    const sent=serializeMessageForInsert(a.userId,{...message,body:object?projection.textBody:message.body,preview:projection.snippet},key);
    sent.bodyObjectId=object?.id??null;
    const attempt=startAttemptStatements(env.DB,a,t.id,key,'resend',{number:1,startedAt:intent.claimedAt});
    const acknowledged=await claimRealSend(env.DB,a,source.row,identity.pin,intent,sent,stage,c.attachmentIds,attempt);
    const receipt=await read();
    if(!receipt) unknown();
    // Do not recover handoff authority from DB reads or a repeated request.
    if(!acknowledged||!receipt.draftConsumed||receipt.handoffObserved)return {receipt,grant:null};
    const grant=Object.freeze({}) as LiveRealGrant<P>;
    live.set(grant,{env,a,intent,prepared,source,pin:identity.pin,sent,stage,checkObjects});
    return {receipt,grant};
  } catch(error){
    const receipt=await read();
    if(receipt)return {receipt,grant:null};
    if(!reserving&&error instanceof ApiError)throw error;
    // After entering the claim boundary even no observed receipt is not proof
    // that it failed. Do not create another intent or grant automatically.
    unknown();
  }
}

/** No provider call. Gives the later orchestrator ONE live prepared payload only
 * if the same acknowledged claim wins the final durable handoff CAS. */
async function burnHandoff<P extends PreparedRealPayload>(grant:LiveRealGrant<P>,assertExecution?:()=>void) {
  const g=live.get(grant);
  if(!g)return null;
  live.delete(grant);
  const {env,a,intent,prepared,source,pin,sent,stage,checkObjects}=g;
  try{
    assertExecution?.();
    await requireStorage(env);
    if(prepared.idempotencyKey!==sent.idempotencyKey||prepared.payloadSha256!==intent.payloadSha256) return null;
    await checkObjects();
    assertExecution?.();
    const time=new Date().toISOString();
    const won=await claimRealHandoff(env.DB,a,source.row,pin,intent,sent,stage,time);
    if(!won.success||won.meta?.changes!==1)return null;
    await checkObjects();
    if(!await verifyRealHandoff(env.DB,a,source.row,pin,intent,sent,stage,time))return null;
    return {g,time,prepared:prepared as P};
  }catch{return null;}
}


/** Source-only handoff probe retained for the staged kernel tests. */
export async function takeStagedRealHandoff<P extends PreparedRealPayload>(grant:LiveRealGrant<P>):Promise<P|null> {
  return (await burnHandoff(grant))?.prepared??null;
}

type Submission=Parameters<PreparedConfirmedResend['submitOnce']>[1];

/** V2 orchestration. Only the original fresh acknowledged claim can consume its grant and obtain
 * the positively observed handoff. Prepare the actual adapter once in confirm,
 * submit the same closure exactly once, and append a bounded safe observation.
 * Never reconstruct a payload or invoke legacy retry after any uncertainty. */
export async function dispatchStagedRealSend(env:CloudflareEnv,a:ConfirmedSender,bytes:Uint8Array,submission:Submission,assertExecution?:()=>void) {
  const confirmed=await confirmStagedRealSend(env,a,bytes,prepareConfirmedResend,assertExecution);
  if(!confirmed.grant)return confirmed.receipt;
  const handoff=await burnHandoff(confirmed.grant,assertExecution);
  const read=async()=>{
    const receipt=await lookup(env,a,confirmed.receipt.id,confirmed.receipt.operationId,confirmed.receipt.requestSha256);
    if(!receipt)unknown();
    return receipt;
  };
  if(!handoff)return read();
  const {g,time,prepared}=handoff;
  let result:ConfirmedResendResult;
  try {
    // An in-flight configuration/cancellation change after durable handoff
    // cannot restore authority or result in a provider request.
    let permitted=true;
    try { assertExecution?.(); await requireStorage(env); assertExecution?.(); } catch { permitted=false; }
    if(!permitted)result={outcome:'stopped',reason:submission.signal?.aborted?'cancelled':'configuration',retryAllowed:false};
    else {
      const claim=Object.freeze({provider:prepared.provider,idempotencyKey:prepared.idempotencyKey,payloadSha256:g.intent.payloadSha256});
      result=await prepared.submitOnce(claim,submission);
    }
  } catch {
    result={outcome:'unknown',reason:'transport',remoteStatus:null,retryAllowed:false};
  }
  try {
    // A lost result ACK never authorizes another append, call or release. Read
    // only. Terminal projections and evidence are a single atomic statement.
    await recordRealObservation(env.DB,g.a,g.source.row,g.intent,time,result,new Date().toISOString());
  } catch { /* lookup-only; never retry write or network */ }
  return read();
}
