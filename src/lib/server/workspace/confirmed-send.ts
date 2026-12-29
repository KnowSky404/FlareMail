import { createHash } from 'node:crypto';
import type { RequestEvent } from '@sveltejs/kit';
import { serializeAddress, serializeAddressList, type MailAddress } from '$lib/domain/mail';
import { utf8ByteLength } from '$lib/domain/utf8';
import { prepareBodyObject, projectBody } from '$lib/server/body';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { parseBoolean } from '$lib/server/config/env';
import { canSubmit, claimSend, finishSend, hasSendStorage, reserveSentBody, sendIdentity, sendReceipt,
  type SendIntent } from '$lib/server/db/confirmed-send';
import { finishDeliveryAttempt, insertOutboundEvent, upsertOutboundReceipt, upsertOutboundStatus } from '$lib/server/db/deliveries';
import { draftGuardFailed } from '$lib/server/db/drafts';
import type { Actor } from '$lib/server/db/organization';
import { ApiError } from '$lib/server/http/api';
import { resolveManagedMailSender } from '$lib/server/mail-identities/sending';
import { FakeOutboundGateway, OutboundGatewayError, validateInput,
  type OutboundMailAttachment, type OutboundMailResult } from '$lib/server/outbound/gateway';
import { consumeOutboundSend } from '$lib/server/outbound/rate-limit';
import { readVerified } from './attachment-export';
import { plainText } from './collection-detail';
import { checkCompositionBody, compositionScope, loadComposition, parseComposition, uploadCompositionBody,verifyStagedRealFileObject,verifyStagedRealBodyObject } from './composition';
import { addresses, conflict, decode, digest, identities, invalid, validRecipients } from './composition-fields';
import { gatewayInput, startAttemptStatements, statusPayload, threadKey } from './outbound';
import { createSentMessage, serializeMessageForInsert, serializeOutboundEventInsert, type WorkspaceContext } from './shared';

export type ConfirmedSender = Actor & WorkspaceContext;
type Sender = ConfirmedSender;
const sha = (s: string|Uint8Array) => createHash('sha256').update(s).digest('hex');
const operation = (v: unknown): v is string => typeof v==='string'
  && /^confirmed-v1\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(v);
function unknown(): never {
  throw new ApiError(503,'SEND_UNKNOWN','无法确认结果，只能查询原操作。',undefined,undefined,false);
}
function requireFake(env: CloudflareEnv) {
  if ((env.APP_ENV!=='development' && env.APP_ENV!=='test') || !parseBoolean(env.ALLOW_FAKE_SERVICES)
    || (env.OUTBOUND_PROVIDER!=='fake' && env.OUTBOUND_PROVIDER!=='demo')) {
    throw new ApiError(503,'SEND_UNAVAILABLE','当前环境不支持模拟发送。',undefined,undefined,false);
  }
}

export async function sendScope(event: RequestEvent) {
  const scope = await compositionScope(event);
  requireFake(scope.env);
  if (event.request.headers.has('idempotency-key')) invalid();
  if (!await hasSendStorage(scope.env.DB)) throw new ApiError(503,'SEND_UNAVAILABLE','确认发送存储不可用。',undefined,undefined,false);
  return scope;
}

async function lookup(db: D1Database,a: Actor,id: string,op: string,sum: string) {
  const prior = await sendReceipt(db,a,op).catch(unknown);
  if (!prior) return null;
  if (prior.id!==id || prior.requestSha256!==sum) conflict();
  return { version: 1,action: 'send',simulation: true,ownerUserId: a.userId,entityKind: 'draft',folder: 'drafts',
    ...prior,messageId: prior.id,retryAllowed: false };
}

export async function lookupSend(db: D1Database,a: Actor,q: URLSearchParams,h: Headers) {
  const op = h.get('x-composition-operation-id'),sum = h.get('x-composition-request-sha256'),id = q.get('id');
  if (!operation(op) || !digest(sum) || q.size!==3 || q.get('entityKind')!=='draft' || q.get('folder')!=='drafts'
    || !id || !/^[a-zA-Z0-9._:-]{1,256}$/u.test(id) || /^email:/iu.test(id)) invalid();
  const receipt = await lookup(db,a,id,op,sum);
  if (!receipt) throw new ApiError(404,'SEND_UNCONFIRMED','未找到可确认的操作，不能据此重发。',undefined,undefined,false);
  return receipt;
}

function command(a: Actor,bytes: Uint8Array,confirm: boolean) {
  if (bytes.length>32768 || (bytes[0]===0xef && bytes[1]===0xbb && bytes[2]===0xbf)) invalid();
  const { input,t } = parseComposition(a,bytes,['operationId','revision','expectedUpdatedAt','bodyRevision',
    'attachmentRevision','attachmentIds','bcc',...(confirm ? ['previewSha256','confirm'] : [])]);
  const { operationId,revision,expectedUpdatedAt,bodyRevision,attachmentRevision,attachmentIds } = input;
  if (t.entityKind!=='draft' || !operation(operationId) || !digest(revision) || typeof expectedUpdatedAt!=='string'
    || (bodyRevision!==null && typeof bodyRevision!=='string') || !Number.isSafeInteger(attachmentRevision)
    || !Array.isArray(attachmentIds) || attachmentIds.length>10 || attachmentIds.some(v => typeof v!=='string')
    || (confirm && (!digest(input.previewSha256) || input.confirm!==true))) invalid();
  return { t,operationId,revision,expectedUpdatedAt,bodyRevision,attachmentRevision:attachmentRevision as number,attachmentIds,
    bcc: addresses(input.bcc),approved: input.previewSha256 };
}

// Fixed length-prefixed UTF-8 fields, including the locally re-entered Bcc.
// The opaque identity pin binds this preview to sender health and the session.
export type Frozen = {
  ownerUserId: string; operationId: string; id: string; addressId: string; domainId: string;
  revision: string; identityRevision: string; from: MailAddress; to: MailAddress[]; cc: MailAddress[];
  replyTo: MailAddress[]; subject: string; text: string; messageId: string; inReplyTo: string|null; references: string|null;
  attachments: { id: string; filename: string; contentType: string; size: number; sha256: string }[];
};
export function sendDigest(p: Frozen,bcc: MailAddress[],real?: {payloadSha256:string;objectPinsSha256:string}) {
  const hash = createHash('sha256');
  const list = (v: MailAddress[]) => [String(v.length),...v.flatMap(a => [a.name,a.email])];
  for (const v of [real?'flaremail-confirmed-real-v2':'flaremail-confirmed-fake-v1',p.ownerUserId,p.operationId,'draft',p.id,'drafts',p.addressId,p.domainId,
    p.revision,p.identityRevision,p.from.name,p.from.email,...list(p.to),...list(p.cc),...list(bcc),...list(p.replyTo),
    p.subject,p.text,p.messageId,p.inReplyTo,p.references,String(p.attachments.length),
    ...p.attachments.flatMap(f => [f.id,f.filename,f.contentType,String(f.size),f.sha256]),
    ...(real?[real.payloadSha256,real.objectPinsSha256]:[])]) {
    if (v===null) hash.update('-:');
    else hash.update(String(utf8ByteLength(v))+':').update(v);
  }
  return hash.digest('hex');
}

export type FreezeCommand = {
  t: ReturnType<typeof command>['t']; operationId:string; revision:string; expectedUpdatedAt:string;
  bodyRevision:string|null; attachmentRevision:number; attachmentIds:string[]; bcc:MailAddress[];
  to?:MailAddress[]; cc?:MailAddress[];
};
export async function freezeConfirmedDraft(env: CloudflareEnv,a: Sender,c: FreezeCommand,stagedReal=false) {
  const { t,operationId,revision } = c;
  const source = await loadComposition(env,a,t,stagedReal);
  const { row:r,files,observed } = source;
  if (revision!==source.revision || c.expectedUpdatedAt!==r.updatedAt || c.bodyRevision!==r.bodyId
    || c.attachmentRevision!==r.attachmentRevision || JSON.stringify(c.attachmentIds)!==JSON.stringify(files.map(f => f.id))) conflict();
  const { from,options } = identities(r);
  await resolveManagedMailSender(env.DB,a.userId,t.addressId);
  const identity = await sendIdentity(env.DB,a,r,stagedReal);
  if (!identity || /[\0\p{Cs}]/u.test(identity.signature)) conflict();
  const to = addresses(decode(r.toJson)),cc = addresses(decode(r.ccJson)),bcc = addresses(decode(r.bcc!));
  const replyTo = addresses(decode(r.replyJson));
  validRecipients(to,cc,bcc);
  if (!to.length || to[0].email!==r.recipient || serializeAddressList(cc)!==r.cc
    || JSON.stringify(bcc)!==JSON.stringify(c.bcc) || (stagedReal && (JSON.stringify(to)!==JSON.stringify(c.to) || JSON.stringify(cc)!==JSON.stringify(c.cc))) || replyTo.length>1
    || replyTo.some(v => !options.some(o => o.canReceive && o.email===v.email && o.name===v.name))) conflict();
  const body = await plainText(env,r,stagedReal && r.bodyId ?
    o=>verifyStagedRealBodyObject(o,r.objectKey!,r.objectSize!,r.objectDigest!,observed[0]):undefined);
  // No caller-supplied Message-ID. Accept only canonical, lossless reply chains.
  if (r.parent!==null || !r.subject.trim() || !body.trim() || /[\0\p{Cs}]/u.test(body) || /[\p{Cc}\p{Cs}]/u.test(r.subject)
    || (r.refs!==null && !r.inReplyTo) || [r.inReplyTo,r.refs].some(v => v!==null &&
      v.split(' ').some(id => !/^<[a-z0-9_+%!-]+(?:\.[a-z0-9_+%!-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)*>$/u.test(id)))) conflict();
  const messageId = '<'+operationId.toLowerCase()+'@'+from.email.split('@')[1]+'>';
  if (stagedReal) {
    const refs=r.refs?.split(' ')??[],parent=r.inReplyTo;
    if ((parent!==null && (parent.split(' ').length!==1 || !refs.length || refs.at(-1)!==parent)) ||
      new Set(refs).size!==refs.length || refs.includes(messageId) || parent===messageId ||
      utf8ByteLength(messageId+(parent??'')+(r.refs??'')+'Message-IDIn-Reply-ToReferences')>8192) conflict();
  }
  const message = createSentMessage({ id: r.id,from: { ...a.profile,name: from.name,email: from.email,signature: identity.signature },
    senderAddressId: t.addressId,to,cc,bcc,replyTo,body,subject: r.subject,messageId,inReplyTo: r.inReplyTo??undefined,
    references: r.refs??undefined,starred: !!r.starred,deliveryStatus: 'submitting' });
  if (message.messageId!==messageId || (message.inReplyTo??null)!==r.inReplyTo || (message.references??null)!==r.refs
    || JSON.stringify([message.toAddresses,message.ccAddresses,message.bccAddresses,message.replyToAddresses])
      !==JSON.stringify([to,cc,bcc,replyTo]) || utf8ByteLength(message.body)>1024*1024) conflict();
  message.threadKey = threadKey(message);
  if (files.length) message.labels = [...message.labels,'Attachment'];
  const providerFiles: OutboundMailAttachment[] = [];
  for (const [index,f] of files.entries()) {
    if (!env.BUCKET || f.mime.length>127 || /[\p{Zl}\p{Zp}]/u.test(f.filename)) conflict();
    const o = await env.BUCKET.get(f.key).catch(conflict);
    const expectedVersion=observed[index+(r.bodyId?1:0)];
    try {
      if (!o || o.key!==f.key || o.size!==f.size || o.version!==expectedVersion) conflict();
      if(stagedReal)verifyStagedRealFileObject(o,f,expectedVersion);
    } catch {
      if(o?.body&&!o.body.locked)await o.body.cancel().catch(()=>{});
      conflict();
    }
    providerFiles.push({ filename: f.filename,contentType: f.mime,disposition: 'attachment',
      bytes: await readVerified(o,f.size,f.sha256).catch(conflict) });
  }
  const key = 'flaremail:confirmed:'+operationId;
  const payload = gatewayInput(message,key,undefined,providerFiles);
  if (replyTo.length) payload.replyTo = replyTo.map(serializeAddress);
  try { validateInput(payload); } catch { conflict(); }
  const preview: Frozen = { ownerUserId: a.userId,operationId,id: r.id,addressId: t.addressId,domainId: t.domainId,
    revision,identityRevision: sha(identity.pin),from: { name: from.name,email: from.email },to,cc,replyTo,
    subject: message.subject,text: message.body,messageId,inReplyTo: r.inReplyTo,references: r.refs,
    attachments: files.map(f => ({ id: f.id,filename: f.filename,contentType: f.mime,size: f.size,sha256: f.sha256 })) };
  const previewSha256 = sendDigest(preview,bcc);
  const object = await prepareBodyObject('workspace_message',r.id,message.body,'',{ canonicalBytes: 2*1024*1024 }).catch(conflict);
  await source.recheck();
  if ((await sendIdentity(env.DB,a,r,stagedReal))?.pin!==identity.pin) conflict();
  return { source,identity,message,key,payload,object,preview: { version: 1,simulation: true,entityKind: 'draft',folder: 'drafts',
    ...preview,bccCount: bcc.length,previewSha256 } };
}

export async function preflightSend(env: CloudflareEnv,a: Sender,bytes: Uint8Array) {
  requireFake(env);
  return (await freezeConfirmedDraft(env,a,command(a,bytes,false))).preview;
}

async function finish(db: D1Database,a: Sender,intent: SendIntent,id: string,key: string,
  result: OutboundMailResult|'stopped'|'rejected') {
  const time = new Date().toISOString(),provider = 'fake';
  const accepted = typeof result==='object';
  const outcome = accepted ? 'accepted' : result;
  const status = accepted ? 'submitted' : 'failed';
  const providerMessageId = accepted ? result.providerMessageId : null;
  const remoteStatus = accepted ? result.remoteStatus : null;
  const summary = 'Simulation: '+outcome;
  const state = statusPayload({ session: a,messageId: id,idempotencyKey: key,provider,status,attempts: 1,
    providerMessageId,lastError: accepted?'':summary,remoteTimestamp: time });
  await finishSend(db,a,intent,outcome,time,[
    upsertOutboundStatus(db,state),
    finishDeliveryAttempt(db,{ messageId: id,attemptNumber: 1,providerMessageId,status,
      error: accepted?null:summary,completedAt: time }),
    upsertOutboundReceipt(db,{ messageId: id,userId: a.userId,provider,attemptNumber: 1,
      resultKind: accepted?'accepted':'permanent_failure',remoteStatus,responsePreview: summary,
      lastEvent: 'submission',lastEventAt: time,createdAt: time,updatedAt: time }),
    insertOutboundEvent(db,serializeOutboundEventInsert({ svixId: 'local:'+id+':submission:1',messageId: id,
      userId: a.userId,provider,providerMessageId,eventType: 'submission',eventCreatedAt: time,summary,
      payloadJson: JSON.stringify({ status }) }))
  ]);
}

// Never use the configured network gateway. Injection is limited to a fake
// instance in the same explicitly opted-in local environments as the route.
export async function confirmSend(env: CloudflareEnv,a: Sender,bytes: Uint8Array,fake = new FakeOutboundGateway()) {
  requireFake(env);
  if (!(fake instanceof FakeOutboundGateway)) invalid();
  const c = command(a,bytes,true);
  const { operationId,t } = c,requestSha256 = sha(bytes);
  const read = () => lookup(env.DB,a,t.id,operationId,requestSha256);
  const prior = await read();
  if (prior) return prior;
  let claiming = false;
  try {
    const { source,identity,message,key,payload,preview,object } = await freezeConfirmedDraft(env,a,c);
    if (preview.previewSha256!==c.approved) conflict();
    const limit = await consumeOutboundSend(env.DB,a.userId);
    if (!limit.allowed) throw new ApiError(429,'SEND_RATE_LIMITED','已达到模拟发送频率限制。');
    const intent = { operationId,requestSha256,previewSha256: preview.previewSha256,claimedAt: new Date().toISOString() };
    const stage = object ? { object,cleanup: new Date(Date.now()+86400000).toISOString() } : null;
    let version: string|undefined;
    if (stage) {
      const reserved = await reserveSentBody(env.DB,a,source.row,identity.pin,intent,stage);
      if (!reserved.success || reserved.meta?.changes!==1) conflict();
      version = await uploadCompositionBody(env,stage.object,message.body).catch(conflict);
    }
    const checkObjects = async () => {
      await source.recheckObjects();
      if (stage) await checkCompositionBody(env,stage.object,version);
    };
    await checkObjects();
    const projection = projectBody(message.body);
    const sent = serializeMessageForInsert(a.userId,{ ...message,body: object?projection.textBody:message.body,
      preview: projection.snippet },key);
    sent.bodyObjectId = object?.id??null;
    const attempt = startAttemptStatements(env.DB,a,t.id,key,'fake',{ number: 1,startedAt: intent.claimedAt });
    claiming = true;
    const claim = await claimSend(env.DB,a,source.row,identity.pin,intent,sent,stage,c.attachmentIds,attempt);
    // Looking up even our own intent cannot recover permission to submit.
    if (!claim) return await read()??unknown();
    let ready = false;
    try {
      await checkObjects();
      ready = !!await canSubmit(env.DB,a,source.row,identity.pin,intent,sent,stage);
    } catch { /* confirmed no handoff */ }
    if (!ready) await finish(env.DB,a,intent,t.id,key,'stopped');
    else {
      let result: OutboundMailResult|'rejected'|undefined;
      try {
        const response = await fake.send(payload);
        if (response.status==='submitted' && typeof response.providerMessageId==='string'
          && /^[a-zA-Z0-9:._-]{1,240}$/u.test(response.providerMessageId) && Number.isInteger(response.remoteStatus)
          && response.remoteStatus>=200 && response.remoteStatus<300) result = response;
      } catch (error) {
        if (error instanceof OutboundGatewayError && error.kind==='client_error' && !error.retryable
          && error.remoteStatus===422) result = 'rejected';
      }
      if (result) await finish(env.DB,a,intent,t.id,key,result);
    }
  } catch (error) {
    const winner = await read();
    if (winner) return winner;
    if (!claiming && error instanceof ApiError) throw error;
    if (draftGuardFailed(error)) conflict();
    unknown();
  }
  return await read()??unknown();
}
