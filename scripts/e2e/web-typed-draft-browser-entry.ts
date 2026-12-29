/** Local synthetic browser fixture entry (never imported by the app). */
import { probeWebSendMode,requestWebReply } from '../../src/lib/client/web-real-send';
import { fetchMailboxPage,fetchInboundDetail,fetchMessageBody } from '../../src/lib/client/workspace-api';
import { cancelWebForwardPreview,selectWebForwardDraft,previewWebForwardDraft,prepareWebForwardCreate,selectWebForwardFile,prepareWebForwardCopy,prepareWebReadyFileChange,selectWebFailedFileRecovery,prepareWebFailedFileAbandon,commitWebFailedFileAbandon,lookupWebFailedFileAbandon,prepareWebTypedDraft,commitWebTypedDraft,lookupWebTypedDraft,readWebTypedDraft,webTypedDraftStore,type WebTypedDraft,type WebForwardPreview,type WebForwardBinding,type WebForwardFileChoice,type WebReadyFileChange,type WebFailedFileRecovery } from '../../src/lib/client/web-typed-draft';
import type { ComposeInput,WorkspaceSnapshot } from '../../src/lib/domain/mail';
const owner='synthetic-owner',addressId='synthetic-address',domainId='synthetic-domain';
const directory=[{id:addressId,domainId,email:'owner@native.test',displayName:'Synthetic owner',lifecycleStatus:'active',sendEnabled:true,isDefaultSender:true,domainEnabled:true,resendStatus:'verified',resendSendingStatus:'enabled',resendCheckedAt:'2026-12-29T00:00:00.000Z',resendCheckFailed:false,sendReady:true}] as const satisfies WorkspaceSnapshot['mailIdentityOptions']['addresses'];
const initial:ComposeInput={subject:'',body:'  Synthetic draft 中文 e\u0301  ',senderAddressId:addressId,to:[{name:'Visible',email:'to@external.test'}],cc:[],bcc:[{name:'Private',email:'bcc@external.test'}],replyTo:[]};
const large='  '+('a'.repeat(600000))+' 中文 e\u0301  ';
function assert(v:unknown){if(!v)throw Error('Typed synthetic assertion failed');}
const store=()=>webTypedDraftStore(localStorage);
const input=(d:WebTypedDraft):ComposeInput=>({draftId:d.target.id,expectedUpdatedAt:d.updatedAt,bodyRevision:d.bodyRevision??undefined,attachmentRevision:d.attachmentRevision,senderAddressId:d.target.addressId,to:d.content.to,cc:d.content.cc,bcc:d.content.bcc,replyTo:d.content.replyTo,subject:d.content.subject,body:d.content.body,attachments:d.attachments,inReplyTo:d.content.inReplyTo,references:d.content.references});
async function start(schema:55|56){
  const mode=await probeWebSendMode();assert(mode.ownerUserId===owner&&mode.mode==='real-v2'&&mode.schemaVersion===schema);
  const first=await prepareWebTypedDraft(mode,'manual-new',initial,directory);if(first.kind!=='planned')throw Error('unexpected');
  // Holding the exact owner lock must deny immediately, without proof or POST.
  let release!:()=>void,acquired!:()=>void;
  const held=new Promise<void>(r=>{release=r;}),ready=new Promise<void>(r=>{acquired=r;});
  const lock=navigator.locks.request('flaremail:typed-draft-write:'+owner,async()=>{acquired();await held;});
  await ready;
  try{await commitWebTypedDraft(mode,first.plan,store(),directory);throw Error('competing create not denied');}
  catch(e){assert((e as {code?:string}).code==='WEB_TYPED_DRAFT_REQUIRED');assert(!store().list(owner).length);}
  finally{release();await lock;}
  const created=await prepareWebTypedDraft(mode,'manual-new',initial,directory);if(created.kind!=='planned')throw Error('unexpected');
  const result=await commitWebTypedDraft(mode,created.plan,store(),directory);
  if(result.kind!=='saved')throw Error('create was not verified');
  assert(result.draft.lineage===(schema===56?'manual':'unknown'));
  assert(result.draft.content.subject===''&&result.draft.content.body===initial.body&&result.draft.content.bcc[0].email==='bcc@external.test');
  store().dismiss(result.proof);
  const unchanged=await prepareWebTypedDraft(mode,'existing-draft',input(result.draft),directory);assert(unchanged.kind==='unchanged');
  const patch=await prepareWebTypedDraft(mode,'existing-draft',{...input(result.draft),subject:'Synthetic updated draft',body:large,bcc:undefined},directory);
  if(patch.kind!=='planned')throw Error('unexpected');
  const patched=await commitWebTypedDraft(mode,patch.plan,store(),directory);
  assert(patched.kind==='lookup-only'&&store().list(owner).length===1&&store().blocked(owner,result.draft.target.id));
  return {draftId:result.draft.target.id};
}
async function recover(){
  const mode=await probeWebSendMode(),pending=store().list(owner);assert(pending.length===1&&pending[0].kind==='patch');
  const result=await lookupWebTypedDraft(mode,pending[0],directory);
  if(result.kind!=='saved')throw Error('patch not recovered');
  assert(result.draft.content.body===large&&result.draft.bodyRevision!==null&&result.draft.content.bcc.length===1&&result.draft.content.bcc[0].email==='bcc@external.test');
  store().dismiss(result.proof);
  const clear=await prepareWebTypedDraft(mode,'existing-draft',{...input(result.draft),bcc:[]},directory);if(clear.kind!=='planned')throw Error('unexpected');
  const cleared=await commitWebTypedDraft(mode,clear.plan,store(),directory);if(cleared.kind!=='saved')throw Error('explicit Bcc clear not verified');
  assert(cleared.draft.content.bcc.length===0&&cleared.draft.content.body===large);
  store().dismiss(cleared.proof);
  const d=await readWebTypedDraft(mode,cleared.draft.target.id,directory);assert(d.content.bcc.length===0&&d.content.body===large&&store().list(owner).length===0);
  return {draftId:d.target.id,bodyBytes:new TextEncoder().encode(d.content.body).length,hasBodyObject:!!d.bodyRevision,hasBcc:d.content.bcc.length>0};
}
async function startDurable(subject:string){
  const mode=await probeWebSendMode();assert(mode.schemaVersion===56);
  const p=await prepareWebTypedDraft(mode,'manual-new',{...initial,subject},directory);if(p.kind!=='planned')throw Error('unexpected');
  const r=await commitWebTypedDraft(mode,p.plan,store(),directory);assert(r.kind==='lookup-only'&&r.proof.issuedSchema===56);
  return {operationId:r.proof.operationId};
}
async function recoverDurable(active:boolean){
  const mode=await probeWebSendMode(),pending=store().list(owner);
  assert(mode.schemaVersion===56&&pending.length===1&&pending[0].kind==='create'&&pending[0].issuedSchema===56);
  const r=await lookupWebTypedDraft(mode,pending[0],directory);
  if(active){
    if(r.kind!=='saved')throw Error('durable active create not adopted');
    assert(r.draft.lineage==='manual'&&r.draft.content.body===initial.body&&r.draft.content.bcc[0].email==='bcc@external.test');
    store().dismiss(r.proof);return {draftId:r.draft.target.id,active:true};
  }
  if(r.kind!=='committed-inactive')throw Error('durable inactive create did not return tombstone');
  store().dismiss(r.proof);return {draftId:r.id,active:false};
}
let pendingForward:WebForwardPreview|null=null;
let currentForwardBinding:WebForwardBinding|null=null,pendingFile:WebForwardFileChoice|null=null,currentForwardDraft:WebTypedDraft|null=null;
async function reviewForward(folder:'inbox'|'sent',subject:string){
  const mode=await probeWebSendMode();assert(mode.schemaVersion===56);
  const {page}=await fetchMailboxPage(new URLSearchParams({folder,section:folder,limit:'40'}));
  const source=page.messages.find(m=>m.subject===subject);if(!source)throw Error('Synthetic forward source missing');
  const selected=await selectWebForwardDraft(mode,source,directory);
  pendingForward=await previewWebForwardDraft(mode,selected);
  assert(pendingForward.subject==='Fwd: '+subject&&pendingForward.body.startsWith('\n\n---------- Forwarded message ----------\n'));
  return {subject:pendingForward.subject,quoted:pendingForward.body};
}
function cancelForward(){if(!pendingForward)throw Error('no preview');cancelWebForwardPreview(pendingForward);pendingForward=null;}
async function createForward(lost:boolean){
  const mode=await probeWebSendMode(),preview=pendingForward;if(!preview)throw Error('no preview');pendingForward=null;
  const plan=prepareWebForwardCreate(mode,preview);
  const r=await commitWebTypedDraft(mode,plan,store(),directory);
  if(lost){
    if(r.kind!=='lookup-only')throw Error('expected uncertain forward create');
    assert(r.proof.kind==='forward-create'&&r.proof.draftId===null&&r.proof.issuedSchema===56);
    return {operationId:r.proof.operationId};
  }
  if(r.kind!=='saved'||!r.forwardBinding)throw Error('forward create not verified');
  currentForwardBinding=r.forwardBinding;currentForwardDraft=r.draft;
  assert(r.draft.lineage==='forward'&&r.draft.content.subject===preview.subject&&r.draft.content.body===preview.body);
  assert([r.draft.content.to,r.draft.content.cc,r.draft.content.bcc,r.draft.content.replyTo,r.draft.content.attachments].every(v=>v.length===0));
  assert(r.draft.content.inReplyTo===null&&r.draft.content.references===null);
  store().dismiss(r.proof);
  return {draftId:r.draft.target.id};
}
async function recoverForward(active:boolean){
  const mode=await probeWebSendMode(),pending=store().list(owner);
  assert(mode.schemaVersion===56&&pending.length===1&&pending[0].kind==='forward-create');
  const r=await lookupWebTypedDraft(mode,pending[0],directory);
  if(active){
    if(r.kind!=='saved')throw Error('forward durable active not recovered');
    assert(!r.forwardBinding&&r.draft.lineage==='forward'&&r.draft.content.to.length===0&&r.draft.content.cc.length===0&&r.draft.content.bcc.length===0&&r.draft.content.attachments.length===0&&r.draft.content.inReplyTo===null&&r.draft.content.references===null);
    store().dismiss(r.proof);return {draftId:r.draft.target.id,active:true};
  }
  if(r.kind!=='committed-inactive')throw Error('forward durable inactive not returned');
  store().dismiss(r.proof);return {draftId:r.id,active:false};
}
async function checkForwardPending(){
  const mode=await probeWebSendMode(),pending=store().list(owner);
  assert(pending.length===1&&pending[0].kind==='forward-create');
  const result=await lookupWebTypedDraft(mode,pending[0],directory);
  assert(result.kind==='lookup-only'&&store().list(owner).length===1);
  return result.kind;
}
/** Test-fixture only: model an existing Reply All draft from a different
 * source client, not an operation exposed by the rendered Web app. */
async function seedExistingReplyAll(subject:string){
  const mode=await probeWebSendMode();assert(mode.schemaVersion===56);
  const {page}=await fetchMailboxPage(new URLSearchParams({folder:'inbox',section:'inbox',limit:'40'}));
  const source=page.messages.find(m=>m.subject===subject);if(!source||source.entityKind!=='inbound'||source.recipientAddressId!==addressId)throw Error('source missing');
  const target={entityKind:'inbound',folder:'inbox',id:source.id,addressId,domainId};
  const prefix='/api/workspace/composition/v1',post=(value:unknown)=>({method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(value)});
  const selected=await requestWebReply(prefix+'/selection',post({ownerUserId:owner,target})) as {revision:string};
  const command={ownerUserId:owner,target,revision:selected.revision,mode:'replyAll',includeText:true,attachments:[]};
  const {draft:d}=await requestWebReply(prefix+'/preview',post(command)) as {draft:{from:{addressId:string;domainId:string;name:string;email:string;canSend:boolean;canReceive:boolean};to:{name:string;email:string}[];cc:{name:string;email:string}[];subject:string;body:string;inReplyTo:string|null;references:string|null}};
  const l=(items:{name:string;email:string}[])=>[String(items.length),...items.flatMap(v=>[v.name,v.email])];
  const values=['flaremail-candidate-v1',owner,target.entityKind,target.id,target.folder,target.addressId,target.domainId,selected.revision,'replyAll','1',d.from.addressId,d.from.domainId,d.from.name,d.from.email,d.from.canSend?'1':'0',d.from.canReceive?'1':'0',...l(d.to),...l(d.cc),d.subject,d.body,d.inReplyTo,d.references,'0'];
  const enc=new TextEncoder(),bytes=enc.encode(values.map(v=>v===null?'-:':enc.encode(v).length+':'+v).join(''));
  const candidateDigest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
  const op=Math.floor(Date.now()/1000)+'.'+crypto.randomUUID();
  const created=await requestWebReply(prefix+'/create/from-source',post({...command,operationId:op,candidateDigest})) as {operation:{id:string}};
  return created.operation.id;
}
async function reviewCopy(filename:string){
  const binding=currentForwardBinding;if(!binding)throw Error('same-window binding unavailable');
  const mode=await probeWebSendMode(),t=binding.source.target;
  const files=t.entityKind==='inbound'?(await fetchInboundDetail(t.id)).detail.attachments:(await fetchMessageBody({id:t.id,folder:t.folder})).attachments;
  const visible=files.find(f=>f.filename===filename);if(!visible)throw Error('synthetic original file missing');
  pendingFile=await selectWebForwardFile(mode,binding,visible);
  return pendingFile.attachment;
}
async function createCopy(lost:boolean){
  const mode=await probeWebSendMode(),selected=pendingFile;if(!selected)throw Error('no verified source file');pendingFile=null;
  const expected=currentForwardDraft;if(!expected)throw Error('current saved destination missing');
  const plan=await prepareWebForwardCopy(mode,selected,expected,directory);
  const r=await commitWebTypedDraft(mode,plan,store(),directory);
  if(lost){assert(r.kind==='lookup-only'&&r.proof.kind==='forward-copy');return {operationId:r.proof.operationId};}
  if(r.kind!=='saved')throw Error('copy not verified');
  const last=r.draft.content.attachments.at(-1);
  assert(last&&last.id!==selected.attachment.id&&last.sha256===selected.attachment.sha256&&last.filename===selected.attachment.filename);
  currentForwardDraft=r.draft;store().dismiss(r.proof);return {draftId:r.draft.target.id,file:last,revision:r.draft.attachmentRevision,ordered:r.draft.content.attachments.map(f=>f.filename)};
}
async function recoverCopy(){
  const mode=await probeWebSendMode(),pending=store().list(owner);assert(pending.length===1&&pending[0].kind==='forward-copy');
  const r=await lookupWebTypedDraft(mode,pending[0],directory);
  if(r.kind!=='saved')throw Error('copy not recovered');
  assert(!r.forwardBinding&&currentForwardBinding===null);store().dismiss(r.proof);
  return {draftId:r.draft.target.id,file:r.draft.content.attachments.at(-1),revision:r.draft.attachmentRevision};
}
async function checkCopyPending(){
  const mode=await probeWebSendMode(),pending=store().list(owner);assert(pending.length===1&&pending[0].kind==='forward-copy');
  const r=await lookupWebTypedDraft(mode,pending[0],directory);assert(r.kind==='lookup-only'&&store().list(owner).length===1);return r.kind;
}
let currentReadyDraft:WebTypedDraft|null=null,pendingReadyPlan:Awaited<ReturnType<typeof prepareWebReadyFileChange>>|null=null;
async function startReadyDraft(subject:string){
  const mode=await probeWebSendMode(),prepared=await prepareWebTypedDraft(mode,'manual-new',{...initial,subject},directory);
  if(prepared.kind!=='planned')throw Error('expected draft create');
  const r=await commitWebTypedDraft(mode,prepared.plan,store(),directory);
  if(r.kind!=='saved')throw Error('manual draft not verified');
  currentReadyDraft=r.draft;store().dismiss(r.proof);return {draftId:r.draft.target.id,revision:r.draft.attachmentRevision};
}
async function observeReadyDraft(id:string){const mode=await probeWebSendMode();currentReadyDraft=await readWebTypedDraft(mode,id,directory);return currentReadyDraft.content.attachments;}
async function prepareReadyChange(change:{action:'add';filename:string;contentType:string;bytes:number[]}|{action:'rename';attachmentId:string;filename:string}|{action:'remove';attachmentId:string}){
  const mode=await probeWebSendMode(),d=currentReadyDraft;if(!d)throw Error('missing observed draft');
  const request:WebReadyFileChange=change.action==='add'?{...change,bytes:Uint8Array.from(change.bytes)}:change;
  pendingReadyPlan=await prepareWebReadyFileChange(mode,d,request,directory);
}
async function commitReadyChange(lost:boolean){
  const mode=await probeWebSendMode(),plan=pendingReadyPlan;if(!plan)throw Error('missing ready-file plan');pendingReadyPlan=null;
  const r=await commitWebTypedDraft(mode,plan,store(),directory);
  if(lost){if(r.kind!=='lookup-only')throw Error('file ACK unexpectedly verified');return {operationId:r.proof.operationId,kind:r.proof.kind};}
  if(r.kind!=='saved')throw Error('file action not verified');
  currentReadyDraft=r.draft;store().dismiss(r.proof);return {draftId:r.draft.target.id,revision:r.draft.attachmentRevision,files:r.draft.content.attachments,body:r.draft.content.body,bcc:r.draft.content.bcc};
}
async function recoverReadyChange(active:boolean){
  const mode=await probeWebSendMode(),pending=store().list(owner);assert(pending.length===1&&pending[0].kind.startsWith('file-'));
  const r=await lookupWebTypedDraft(mode,pending[0],directory);
  if(!active){assert(r.kind==='lookup-only');return r.kind;}
  if(r.kind!=='saved')throw Error('file operation not received');
  currentReadyDraft=r.draft;store().dismiss(r.proof);return {draftId:r.draft.target.id,revision:r.draft.attachmentRevision,files:r.draft.content.attachments};
}
let failedSelection:WebFailedFileRecovery|null=null;
async function reviewFailedRecovery(id:string){
  const mode=await probeWebSendMode(),{page}=await fetchMailboxPage(new URLSearchParams({folder:'drafts',section:'drafts',limit:'40'}));
  const message=page.messages.find(m=>m.id===id);if(!message)throw Error('Current Drafts selection not found');
  failedSelection=await selectWebFailedFileRecovery(mode,message,directory);return failedSelection;
}
async function abandonFailedRecovery(attachmentId:string,lost:boolean){
  const mode=await probeWebSendMode(),s=failedSelection;if(!s)throw Error('Missing verified recovery choice');
  const plan=prepareWebFailedFileAbandon(mode,s,attachmentId);failedSelection=null;
  const r=await commitWebFailedFileAbandon(mode,plan,store());
  if(lost){assert(r.kind==='lookup-only');return {kind:r.kind,operationId:r.proof.operationId};}
  if(r.kind!=='recovered')throw Error('Not verified');failedSelection=r.selection;store().dismiss(r.proof);return r.selection;
}
async function recoverFailedAbandon(active:boolean){
  const mode=await probeWebSendMode(),pending=store().list(owner);assert(pending.length===1&&pending[0].kind==='failed-abandon');
  // A metadata-only recovery must never go through a generic draft lookup.
  assert((await lookupWebTypedDraft(mode,pending[0],directory)).kind==='lookup-only');
  const r=await lookupWebFailedFileAbandon(mode,pending[0]);
  if(!active){assert(r.kind==='lookup-only');return r.kind;}
  if(r.kind!=='recovered')throw Error('Not recovered');failedSelection=r.selection;store().dismiss(r.proof);return r.selection;
}
Object.assign(window,{__flaremailTypedSynthetic:{start,recover,startDurable,recoverDurable,reviewForward,cancelForward,createForward,recoverForward,checkForwardPending,seedExistingReplyAll,reviewCopy,createCopy,recoverCopy,checkCopyPending,startReadyDraft,observeReadyDraft,prepareReadyChange,commitReadyChange,recoverReadyChange,reviewFailedRecovery,abandonFailedRecovery,recoverFailedAbandon}});
