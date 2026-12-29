import { parseAddressList, type ComposeInput, type ComposeMode, type WorkspaceSnapshot } from '$lib/domain/mail';
import { ClientApiError } from './api';
import { fetchDraftDetail, persistDraft } from './workspace-api';
import { verifiedReplyMatches, type WebVerifiedReply } from './web-authoritative-reply';
import { prepareWebRealReview, ensureWebRealCapability, verifyWebSavedDraft, type WebSendMode, type VisibleWebDraft } from './web-real-send';

type Detail = Awaited<ReturnType<typeof fetchDraftDetail>>;
type Address = WorkspaceSnapshot['mailIdentityOptions']['addresses'][number];
const invalid = (): never => { throw new ClientApiError(409,'WEB_REAL_SEND_REVIEW_REQUIRED','The saved draft could not be verified.'); };
export class WebDraftSaveUncertain extends Error { constructor(){super('Draft save could not be confirmed.');} }
export class WebRealComposeUnsupported extends Error { constructor(){super('This composition is not supported by real send yet.');} }
const roles = (input: ComposeInput) => ({to:parseAddressList(input.to ?? input.toEmail ?? ''),cc:parseAddressList(input.cc ?? []),bcc:parseAddressList(input.bcc ?? []),replyTo:parseAddressList(input.replyTo ?? [])});
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
function pins(files:NonNullable<ComposeInput['attachments']>){
  return files.map(f=>{
    if(!f.id||f.state!=='ready'||f.inline||!f.sha256||!/^[a-f0-9]{64}$/.test(f.sha256))return invalid();
    return {id:f.id,filename:f.filename,contentType:f.contentType,size:f.size,sha256:f.sha256};
  });
}
function snapshot(mode:WebSendMode,detail:Detail,addresses:readonly Address[],id:string,reply?:WebVerifiedReply):VisibleWebDraft{
  const {message:m,attachments,bodyRevision,attachmentRevision}=detail;
  const sender=addresses.find(a=>a.id===m.senderAddressId);
  if(m.id!==id||m.folder!=='drafts'||m.source!=='workspace'||!sender||sender.email!==m.fromEmail||!Number.isSafeInteger(attachmentRevision)||attachmentRevision<0||!(bodyRevision===null||typeof bodyRevision==='string')||!Array.isArray(attachments))return invalid();
  if((!reply&&(m.inReplyTo||m.references))||m.html?.trim()||detail.html?.trim())throw new WebRealComposeUnsupported();
  if(!Array.isArray(m.toAddresses)||!Array.isArray(m.ccAddresses)||!Array.isArray(m.bccAddresses)||!Array.isArray(m.replyToAddresses))return invalid();
  if(reply&&(!verifiedReplyMatches(reply,mode,{draftId:id,senderAddressId:sender.id,to:m.toAddresses,cc:m.ccAddresses,bcc:m.bccAddresses,replyTo:m.replyToAddresses,subject:m.subject,body:m.body,inReplyTo:m.inReplyTo,references:m.references})||reply.domainId!==sender.domainId||reply.from.name!==m.fromName||reply.from.email!==m.fromEmail))invalid();
  // Created typed quote text retains leading newlines; the legacy detail
  // projection trims inline text. Restore only the exact readback-proven
  // initial body on the same receipt coordinates, then typed selection
  // independently checks it before any preparatory write.
  const body=reply&&m.sentAt===reply.initialUpdatedAt&&bodyRevision===reply.initialBodyRevision&&attachmentRevision===0&&m.body===reply.initialBody.trim()?reply.initialBody:m.body;
  return {ownerUserId:mode.ownerUserId,target:{entityKind:'draft',folder:'drafts',id,addressId:sender.id,domainId:sender.domainId},expectedUpdatedAt:m.sentAt,bodyRevision,attachmentRevision,from:{name:m.fromName,email:m.fromEmail},to:m.toAddresses,cc:m.ccAddresses,bcc:m.bccAddresses,replyTo:m.replyToAddresses,subject:m.subject,body,attachments:pins(attachments),sourceAuthority:reply?'verified-source':'manual-compose',inReplyTo:m.inReplyTo??null,references:m.references??null};
}
function matchesInput(d:VisibleWebDraft,input:ComposeInput){
  return d.target.addressId===input.senderAddressId&&d.subject===input.subject.trim()&&(d.body===input.body.trim()||(d.sourceAuthority==='verified-source'&&d.body===input.body))&&same(d.to,roles(input).to)&&same(d.cc,roles(input).cc)&&same(d.bcc,roles(input).bcc)&&same(d.replyTo,roles(input).replyTo)&&same(d.attachments,pins(input.attachments??[]));
}
const defaultApis={detail:(id:string)=>fetchDraftDetail(id,undefined,{activeOnly:true}),save:persistDraft,ensure:ensureWebRealCapability,verify:verifyWebSavedDraft,review:prepareWebRealReview};
/** No send here. Use legacy *draft-save* only for eligible manually composed
 * text; read exact active draft and verify again through typed V1 before V2. */
export async function prepareWebComposerReview(mode:WebSendMode,kind:ComposeMode,input:ComposeInput,addresses:readonly Address[],stillCurrent:()=>boolean,onSaved:(detail:Detail)=>void,apis=defaultApis,reply?:WebVerifiedReply){
  const captured:ComposeInput=JSON.parse(JSON.stringify(input));
  const current=()=>{if(!stillCurrent())invalid();};
  if(mode.mode!=='real-v2'||kind==='forward'||(kind==='reply'?!verifiedReplyMatches(reply,mode,captured):Boolean(reply||captured.inReplyTo||captured.references))||captured.html?.trim()||captured.overwrite||captured.saveAsCopy)throw new WebRealComposeUnsupported();
  await apis.ensure(mode);current();
  let d:VisibleWebDraft|undefined;
  if(captured.draftId){
    const detail=await apis.detail(captured.draftId);current();
    d=snapshot(mode,detail,addresses,captured.draftId,reply);
    if(d.expectedUpdatedAt!==captured.expectedUpdatedAt||d.bodyRevision!==(captured.bodyRevision??null)||d.attachmentRevision!==(captured.attachmentRevision??0)||!same(d.attachments,pins(captured.attachments??[])))invalid();
    await apis.verify(mode,d);current();
    // V1 selection intentionally returns only Bcc presence. Never overwrite
    // an existing Bcc draft through legacy save when the complete saved list
    // cannot be independently attested. Unchanged explicit Bcc is verified
    // by the later V2 preflight against its strict stored list.
    if(!matchesInput(d,captured)&&d.bcc.length)throw new WebRealComposeUnsupported();
  }
  if(!d||!matchesInput(d,captured)){
    let detail:Detail;
    try{
      const result=await apis.save(captured);
      current();
      if(!result.message?.id||(captured.draftId&&result.message.id!==captured.draftId)||result.message.folder!=='drafts'||result.message.source!=='workspace')invalid();
      detail=await apis.detail(result.message.id);current();
      if(detail.message.sentAt!==result.message.sentAt||detail.bodyRevision!==(result.bodyRevision??null)||detail.attachmentRevision!==result.attachmentRevision)invalid();
      d=snapshot(mode,detail,addresses,result.message.id,reply);
      if(!matchesInput(d,captured))invalid();
      await apis.verify(mode,d);current();
      onSaved(detail);
    }catch{throw new WebDraftSaveUncertain();}
  }
  current();
  return apis.review(mode,d);
}
