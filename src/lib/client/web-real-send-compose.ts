import { inspectAddressList,type ComposeInput,type ComposeMode,type MailAddress,type WorkspaceSnapshot } from '$lib/domain/mail';
import { ClientApiError } from './api';
import { verifiedReplyMatches,type WebVerifiedReply } from './web-authoritative-reply';
import { readWebTypedDraft,type WebTypedDraft } from './web-typed-draft';
import { prepareWebRealReview,ensureWebRealCapability,validateWebSendMode,type WebSendMode,type VisibleWebDraft } from './web-real-send';

type Address=WorkspaceSnapshot['mailIdentityOptions']['addresses'][number];
function invalid():never{throw new ClientApiError(409,'WEB_REAL_SEND_REVIEW_REQUIRED','The saved draft could not be verified.');}
export class WebRealComposeUnsupported extends Error { constructor(){super('This composition is not supported by real send yet.');} }
function addresses(value:unknown):MailAddress[]{
  const entries=inspectAddressList(value);
  if(entries.some(e=>!e.address))invalid();
  return entries.map(e=>e.address!);
}
const roles=(input:ComposeInput)=>({to:addresses(input.to??input.toEmail??''),cc:addresses(input.cc??[]),bcc:addresses(input.bcc??[]),replyTo:addresses(input.replyTo??[])});
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
function pins(files:NonNullable<ComposeInput['attachments']>){
  return files.map(f=>{
    if(!f.id||f.state!=='ready'||f.inline||!f.sha256||!/^[a-f0-9]{64}$/.test(f.sha256))return invalid();
    return {id:f.id,filename:f.filename,contentType:f.contentType,size:f.size,sha256:f.sha256};
  });
}
function snapshot(mode:WebSendMode,kind:ComposeMode,d:WebTypedDraft,directory:readonly Address[],id:string,reply?:WebVerifiedReply):VisibleWebDraft{
  const c=d.content,sender=directory.find(a=>a.id===d.target.addressId);
  if(d.ownerUserId!==mode.ownerUserId||d.target.id!==id||d.target.entityKind!=='draft'||d.target.folder!=='drafts'||
    !sender||sender.email!==c.from.email||sender.domainId!==d.target.domainId||c.from.addressId!==sender.id||c.from.domainId!==sender.domainId||!c.from.canSend||
    !Number.isSafeInteger(d.attachmentRevision)||d.attachmentRevision<0||!(d.bodyRevision===null||typeof d.bodyRevision==='string'))invalid();
  const lineage=kind==='reply'?'reply':kind==='forward'?'forward':'manual';
  // On 56 a fresh typed classifier, not a remembered local create grant or
  // empty RFC fields, defines the allowed origin for this editor. An older
  // schema cannot authorize new source-derived reviews from reopened state.
  if((lineage!=='reply'&&(c.inReplyTo||c.references))||d.message.html?.trim()||
    (mode.schemaVersion===56?d.lineage!==lineage:lineage!=='manual'&&!reply))throw new WebRealComposeUnsupported();
  if(reply&&(!verifiedReplyMatches(reply,mode,{draftId:id,senderAddressId:sender.id,to:c.to,cc:c.cc,bcc:c.bcc,replyTo:c.replyTo,subject:c.subject,body:c.body,inReplyTo:c.inReplyTo,references:c.references})||reply.domainId!==sender.domainId||reply.from.name!==c.from.name||reply.from.email!==c.from.email))invalid();
  return {ownerUserId:mode.ownerUserId,target:d.target,expectedUpdatedAt:d.updatedAt,bodyRevision:d.bodyRevision,attachmentRevision:d.attachmentRevision,
    from:{name:c.from.name,email:c.from.email},to:c.to,cc:c.cc,bcc:c.bcc,replyTo:c.replyTo,subject:c.subject,body:c.body,attachments:c.attachments,
    sourceAuthority:lineage==='manual'?'manual-compose':'verified-source',inReplyTo:c.inReplyTo,references:c.references};
}
function matchesInput(d:VisibleWebDraft,input:ComposeInput){
  const r=roles(input);
  return d.target.addressId===input.senderAddressId&&d.subject===input.subject&&d.body===input.body&&same(d.to,r.to)&&same(d.cc,r.cc)&&same(d.bcc,r.bcc)&&same(d.replyTo,r.replyTo)&&same(d.attachments,pins(input.attachments??[]))&&d.inReplyTo===(input.inReplyTo??null)&&d.references===(input.references??null);
}
const defaultAPIs={read:readWebTypedDraft,ensure:ensureWebRealCapability,review:prepareWebRealReview};
/** No provider submission here and no legacy draft save. The editor supplies
 * its explicit typed-save action; exact typed readback/lineage and then
 * independent V2 selection+preview are required before a send grant exists. */
export async function prepareWebComposerReview(mode:WebSendMode,kind:ComposeMode,input:ComposeInput,directory:readonly Address[],stillCurrent:()=>boolean,onSaved:(draft:WebTypedDraft)=>void,save:(input:ComposeInput)=>Promise<WebTypedDraft>,reply?:WebVerifiedReply,apis=defaultAPIs){
  mode=validateWebSendMode(mode);const captured=structuredClone(input),addresses=structuredClone(directory);
  const current=()=>{if(!stillCurrent())invalid();};
  if(mode.mode!=='real-v2'||!['new','draft','reply','forward'].includes(kind)||(!captured.draftId&&kind!=='new')||captured.messageId!=null||
    (kind==='forward'&&mode.schemaVersion!==56)||
    (kind==='reply'?(reply?!verifiedReplyMatches(reply,mode,captured):mode.schemaVersion!==56):Boolean(reply||captured.inReplyTo||captured.references))||
    captured.html?.trim()||captured.overwrite||captured.saveAsCopy)throw new WebRealComposeUnsupported();
  if(!roles(captured).to.length)throw new WebRealComposeUnsupported();
  current();await apis.ensure(mode);current();
  let d:VisibleWebDraft|undefined;
  if(captured.draftId){
    const exact=await apis.read(mode,captured.draftId,addresses);current();
    d=snapshot(mode,kind,exact,addresses,captured.draftId,reply);
    if(captured.bcc===undefined&&d.bcc.length||captured.replyTo===undefined&&d.replyTo.length)throw new WebRealComposeUnsupported();
    if(d.expectedUpdatedAt!==captured.expectedUpdatedAt||d.bodyRevision!==(captured.bodyRevision??null)||d.attachmentRevision!==(captured.attachmentRevision??0)||!same(d.attachments,pins(captured.attachments??[]))||d.inReplyTo!==(captured.inReplyTo??null)||d.references!==(captured.references??null))invalid();
  }
  if(!d||!matchesInput(d,captured)){
    const saved=await save(captured);current();
    if(captured.draftId&&saved.target.id!==captured.draftId)invalid();
    d=snapshot(mode,kind,saved,addresses,saved.target.id,reply);
    if(!matchesInput(d,captured))invalid();
    onSaved(saved);
  }
  current();return apis.review(mode,d);
}
