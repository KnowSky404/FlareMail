import { ClientApiError } from './api';
import { inspectAddressList,isValidMailboxEmail,MAIL_LIMITS,sanitizeFilename,type ComposeInput,type MailAddress,type MailAttachmentSummary,type MailMessage,type WorkspaceSnapshot } from '$lib/domain/mail';
import { requestWebTypedDraft,requireWebModernDraftMode,type WebSendMode,type WebSendTarget } from './web-real-send';

const root='/api/workspace/composition/v1',lineageRoot='/api/workspace/composition/v2';
type API=typeof requestWebTypedDraft;
type DirectoryAddress=WorkspaceSnapshot['mailIdentityOptions']['addresses'][number];
type Choice=MailAddress&{addressId:string;domainId:string;canSend:boolean;canReceive:boolean};
type FilePin={id:string;filename:string;contentType:string;size:number;sha256:string};
type Canonical={from:Choice;to:MailAddress[];cc:MailAddress[];bcc:MailAddress[];replyTo:MailAddress[];subject:string;body:string;attachments:FilePin[];inReplyTo:string|null;references:string|null};
export type WebDraftLineage='manual'|'reply'|'replyAll'|'forward'|'unknown';
export type WebTypedDraft=Readonly<{ownerUserId:string;lineage:WebDraftLineage;target:WebSendTarget;revision:string;updatedAt:string;bodyRevision:string|null;attachmentRevision:number;options:Choice[];content:Canonical;message:MailMessage;attachments:MailAttachmentSummary[]}>;
function invalid():never{throw new ClientApiError(409,'WEB_TYPED_DRAFT_REQUIRED','The draft must be verified before saving.');}
/** Only signaled after the exact active-draft owner/receipt and safe
 * historical incomplete file summaries have been verified locally. Generic
 * errors, missing scope, malformed data and ready R2 failures never grant it. */
export class WebIncompleteDraftFiles extends ClientApiError{
  constructor(){super(409,'WEB_INCOMPLETE_DRAFT_FILES','This verified active draft contains incomplete attachment attempts.');}
}
const dict=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const exact=(v:unknown,keys:string[]):v is Record<string,unknown>=>dict(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const whole=(re:RegExp,v:unknown):v is string=>typeof v==='string'&&re.exec(v)?.[0]===v;
const id=(v:unknown):v is string=>whole(/^[A-Za-z0-9:._-]{1,128}$/u,v);
const draftId=(v:unknown):v is string=>whole(/^[A-Za-z0-9:._-]{1,128}$/u,v)&&!/^email:/iu.test(v)&&v!=='.'&&v!=='..';
const uuid=(v:unknown):v is string=>whole(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,v);
const sha=(v:unknown):v is string=>whole(/^[a-f0-9]{64}$/u,v);
const op=(v:unknown):v is string=>whole(/^\d{10}\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,v);
const iso=(v:unknown):v is string=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v;
const count=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
const encoder=new TextEncoder(),length=(s:string)=>encoder.encode(s).length;
const clean=(v:unknown,n:number):v is string=>typeof v==='string'&&length(v)<=n&&!/[\0\p{Cs}]/u.test(v);
const hashBytes=async(b:ArrayBuffer)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b)),v=>v.toString(16).padStart(2,'0')).join('');
const hash=(s:string)=>hashBytes(encoder.encode(s).buffer);
const same=(a:unknown,b:unknown):boolean=>a===b||(Array.isArray(a)||Array.isArray(b)?Array.isArray(a)&&Array.isArray(b)&&a.length===b.length&&a.every((v,i)=>same(v,b[i])):dict(a)&&dict(b)&&Object.keys(a).length===Object.keys(b).length&&Object.keys(a).every(k=>Object.hasOwn(b,k)&&same(a[k],b[k])));
function freeze<T>(v:T):T{if(v&&typeof v==='object'){Object.freeze(v);for(const x of Object.values(v))freeze(x);}return v;}
const json=(body:unknown,method='POST'):RequestInit=>({method,headers:{'content-type':'application/json'},body:JSON.stringify(body)});
const mailbox=(v:unknown):v is MailAddress=>exact(v,['name','email'])&&clean(v.name,800)&&v.name.length<=MAIL_LIMITS.name&&v.name.trim()===v.name&&!/[\p{Cc}\p{Cf}]/u.test(v.name)&&typeof v.email==='string'&&v.email===v.email.toLowerCase()&&v.email===v.email.trim()&&isValidMailboxEmail(v.email);
const list=(v:unknown):v is MailAddress[]=>Array.isArray(v)&&v.length<=MAIL_LIMITS.recipients&&v.every(mailbox);
function recipients(v:unknown):MailAddress[]{
  if(typeof v!=='string'&&!Array.isArray(v))invalid();
  const raw=inspectAddressList(v);
  if(raw.some(x=>x.address===null))invalid();
  const parsed=raw.map(x=>x.address!);
  if(!list(parsed))invalid();
  return parsed;
}
function choice(v:unknown):v is Choice{
  return exact(v,['name','email','addressId','domainId','canSend','canReceive'])&&mailbox({name:v.name,email:v.email})&&id(v.addressId)&&id(v.domainId)&&typeof v.canSend==='boolean'&&typeof v.canReceive==='boolean';
}
function file(v:unknown):v is FilePin{
  return exact(v,['id','filename','contentType','size','sha256'])&&id(v.id)&&clean(v.filename,MAIL_LIMITS.filename)&&!!v.filename&&!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v.filename)
    &&whole(/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u,v.contentType)&&v.contentType.length<=127&&count(v.size)&&v.size<=8*1024*1024&&sha(v.sha256);
}
const files=(v:unknown):v is FilePin[]=>Array.isArray(v)&&v.length<=10&&v.every(file)&&new Set(v.map(x=>x.id)).size===v.length;
function attachmentPins(v:unknown):FilePin[]{
  if(!Array.isArray(v)||v.length>10)invalid();
  const pins=v.map(x=>{
    if(!dict(x)||x.state!=='ready'||x.inline!==false||x.contentId!=null||x.disposition==='inline')invalid();
    const p={id:x.id,filename:x.filename,contentType:x.contentType,size:x.size,sha256:x.sha256};
    if(!file(p))invalid();return p;
  });
  if(!files(pins))invalid();return pins;
}
function owner(mode:WebSendMode){const m=requireWebModernDraftMode(mode);if(!id(m.ownerUserId))invalid();return m.ownerUserId;}
const targetFor=(id:string,a:{addressId:string;domainId:string}):WebSendTarget=>({entityKind:'draft',folder:'drafts',id,addressId:a.addressId,domainId:a.domainId});
function validateThread(m:Record<string,unknown>){
  const parent=m.inReplyTo??null,refs=m.references??null;
  if((parent!==null&&!clean(parent,8192))||(refs!==null&&!clean(refs,8192))||m.messageId!=null)invalid();
  // Saving preserves RFC data, never interprets it as source authority.
  return {inReplyTo:parent as string|null,references:refs as string|null};
}
function projectedSubject(s:string){return s.trim()||'未命名草稿';}
function scopedAddress(addresses:readonly DirectoryAddress[],addressId:unknown){
  const found=addresses.filter(a=>a.id===addressId);
  if(found.length!==1||!id(found[0].id)||!id(found[0].domainId)||!isValidMailboxEmail(found[0].email)||found[0].email!==found[0].email.toLowerCase())invalid();
  return found[0];
}

/** Pair active draft receipt with independently scoped typed selection; use
 * canonical typed text, not the legacy UI's trim/untitled projection. */
export async function readWebTypedDraft(mode:WebSendMode,draft:string,addresses:readonly DirectoryAddress[],api:API=requestWebTypedDraft):Promise<WebTypedDraft>{
  mode=requireWebModernDraftMode(mode);addresses=structuredClone(addresses);
  const user=owner(mode);if(!draftId(draft))invalid();
  const d=await api('/api/workspace/drafts/'+draft+'?active=1',{method:'GET'});
  if(!exact(d,['message','html','bodyRevision','attachmentRevision','attachments','receipt'])||!dict(d.message)||d.html!==''||
    !(d.bodyRevision===null||id(d.bodyRevision))||!count(d.attachmentRevision)||!Array.isArray(d.attachments))invalid();
  const m=d.message,a=scopedAddress(addresses,m.senderAddressId),target=targetFor(draft,{addressId:a.id,domainId:a.domainId});
  if(m.id!==draft||m.folder!=='drafts'||m.source!=='workspace'||m.entityKind!==undefined&&m.entityKind!=='draft'||m.ownerUserId!==undefined&&m.ownerUserId!==user||m.fromEmail!==a.email||!mailbox({name:m.fromName,email:m.fromEmail})||!iso(m.sentAt)||m.html!=='')invalid();
  const t=validateThread(m);
  if(!d.attachments.every(x=>exact(x,['id','filename','contentType','size','inline','contentId','disposition','state','sha256'])&&x.contentId===null&&x.disposition==='attachment'))invalid();
  if(!same(d.receipt,{version:1,ownerUserId:user,entityKind:'draft',folder:'drafts',id:draft,status:'active',updatedAt:m.sentAt,bodyRevision:d.bodyRevision,attachmentRevision:d.attachmentRevision}))invalid();
  // Prove common active-detail shape before distinguishing incomplete from
  // ready files. A malformed normal draft must not gain a recovery choice.
  if(!list(m.toAddresses)||!list(m.ccAddresses)||!list(m.bccAddresses)||!list(m.replyToAddresses)||
    !clean(m.subject,MAIL_LIMITS.subject)||/[\p{Cc}]/u.test(m.subject)||!clean(m.body,1024*1024)||
    m.toEmail!==(m.toAddresses[0]?.email??'')||!clean(m.toName,800)||!clean(m.preview,2048)||typeof m.read!=='boolean'||typeof m.starred!=='boolean'||
    !Array.isArray(m.labels)||m.labels.length>32||!m.labels.every(v=>clean(v,256))||m.deliveryStatus!=='draft'||m.hasAttachments!==Boolean(d.attachments.length))invalid();
  if(d.attachments.some(f=>f.state==='failed'||f.state==='uploading')){
    if(d.attachments.length>10||!d.attachments.every(f=>draftId(f.id)&&webReadyFileName(f.filename)&&validMime(f.contentType)&&count(f.size)&&f.size<=8*1024*1024&&
      f.inline===false&&f.contentId===null&&f.disposition==='attachment'&&
      (f.state==='ready'&&sha(f.sha256)||(f.state==='failed'||f.state==='uploading')&&(f.sha256===null||sha(f.sha256))))||
      new Set(d.attachments.map(f=>f.id)).size!==d.attachments.length)invalid();
    throw new WebIncompleteDraftFiles();
  }
  const pins=attachmentPins(d.attachments);
  const s=await api(root+'/selection',json({ownerUserId:user,target}));
  if(!exact(s,['version','ownerUserId','target','revision','subject','archivedAt','from','options','to','cc','replyTo','hasBcc','body','updatedAt','bodyRevision','attachmentRevision','attachments'])||
    s.version!==1||s.ownerUserId!==user||!same(s.target,target)||!sha(s.revision)||s.archivedAt!==null||!choice(s.from)||!s.from.canSend||s.from.addressId!==a.id||s.from.domainId!==a.domainId||s.from.email!==m.fromEmail||s.from.name!==m.fromName||
    !Array.isArray(s.options)||s.options.length>100||!s.options.every(choice)||new Set(s.options.map(x=>x.addressId)).size!==s.options.length||!s.options.some(x=>same(x,s.from))||
    !list(s.to)||!list(s.cc)||!list(s.replyTo)||!list(m.bccAddresses)||s.hasBcc!==(m.bccAddresses.length>0)||!same(m.toAddresses,s.to)||!same(m.ccAddresses,s.cc)||!same(m.replyToAddresses,s.replyTo)||
    !clean(s.subject,MAIL_LIMITS.subject)||/[\p{Cc}]/u.test(s.subject)||!clean(s.body,1024*1024)||m.subject!==projectedSubject(s.subject)||
    (m.body!==s.body&&!(d.bodyRevision===null&&m.body===s.body.trim()))||s.updatedAt!==m.sentAt||s.bodyRevision!==d.bodyRevision||s.attachmentRevision!==d.attachmentRevision||!files(s.attachments)||!same(s.attachments,pins))invalid();
  let lineage:WebDraftLineage='unknown';
  if(mode.schemaVersion===56){
    const r=await api(lineageRoot+'/draft-lineage',json({ownerUserId:user,target,revision:s.revision}));
    if(!exact(r,['version','action','ownerUserId','target','revision','kind'])||r.version!==1||r.action!=='draft-lineage'||r.ownerUserId!==user||!same(r.target,target)||r.revision!==s.revision||
      !['manual','reply','replyAll','forward','unknown'].includes(r.kind as string))invalid();
    lineage=r.kind as WebDraftLineage;
  }
  const message:MailMessage={id:draft,folder:'drafts',source:'workspace',senderAddressId:a.id,fromName:s.from.name,fromEmail:s.from.email,toName:m.toName,toEmail:m.toEmail as string,toAddresses:s.to,ccAddresses:s.cc,bccAddresses:m.bccAddresses,replyToAddresses:s.replyTo,subject:s.subject,body:s.body,html:'',preview:m.preview,sentAt:m.sentAt,labels:m.labels,read:m.read,starred:m.starred,deliveryStatus:'draft',hasAttachments:m.hasAttachments,...t,messageId:null};
  return freeze(structuredClone({ownerUserId:user,lineage,target,revision:s.revision,updatedAt:m.sentAt,bodyRevision:d.bodyRevision,attachmentRevision:d.attachmentRevision,options:s.options,content:{from:s.from,to:s.to,cc:s.cc,bcc:m.bccAddresses,replyTo:s.replyTo,subject:s.subject,body:s.body,attachments:pins,...t},
    message,attachments:d.attachments as MailAttachmentSummary[]}));
}
function visible(input:ComposeInput){
  if(input.html?.trim()||input.overwrite||input.saveAsCopy||!clean(input.subject,MAIL_LIMITS.subject)||/[\p{Cc}]/u.test(input.subject)||!clean(input.body,1024*1024))invalid();
  const to=recipients(input.to??input.toEmail??[]),cc=recipients(input.cc??[]),bcc=recipients(input.bcc??[]),replyTo=recipients(input.replyTo??[]);
  validateRoles({to,cc,bcc,replyTo});
  return {to,cc,bcc,replyTo,subject:input.subject,body:input.body};
}
function validateRoles(r:{to:MailAddress[];cc:MailAddress[];bcc:MailAddress[];replyTo:MailAddress[]}){
  const all=[...r.to,...r.cc,...r.bcc];if(all.length>MAIL_LIMITS.recipients||new Set(all.map(x=>x.email)).size!==all.length||r.replyTo.length>1)invalid();
}
const newOperation=()=>Math.floor(Date.now()/1000)+'.'+crypto.randomUUID();
type ReadyFileKind='file-add'|'file-rename'|'file-remove';
const readyFileKind=(kind:unknown):kind is ReadyFileKind=>kind==='file-add'||kind==='file-rename'||kind==='file-remove';
type Plan=Readonly<{kind:'create'|'patch'|'forward-create'|'forward-copy'|ReadyFileKind;ownerUserId:string;issuedSchema:number;draftId:string|null;expectedAddressId:string;expectedDomainId:string;operationId:string}>;
type FileMetadata=Omit<FilePin,'id'>;
type ReadyFileEdit={action:'add'}&FileMetadata|{action:'rename';attachmentId:string;filename:string}|{action:'remove';attachmentId:string};
const plans=new WeakMap<Plan,{bytes:string|ArrayBuffer;expected:Canonical;before?:WebTypedDraft;forwardSource?:WebForwardChoice;copy?:WebForwardFileChoice;fileEdit?:ReadyFileEdit}>();
function contentDigest(c:Canonical){
  // Deterministic explicit field order; private data stays in memory, only
  // the commitment is retained for recovery after reload.
  const list=(a:MailAddress[])=>[String(a.length),...a.flatMap(x=>[x.name,x.email])];
  return hash(['flaremail-web-typed-draft-v1',c.from.addressId,c.from.domainId,c.from.name,c.from.email,...list(c.to),...list(c.cc),...list(c.bcc),...list(c.replyTo),c.subject,c.body,c.inReplyTo,c.references,String(c.attachments.length),...c.attachments.flatMap(f=>[f.id,f.filename,f.contentType,String(f.size),f.sha256])].map(v=>v===null?'-:':length(v)+':'+v).join(''));
}
async function copyCommitment(before:Canonical,file:FilePin){
  // The server generates a new attachment ID. Bind the entire previous
  // canonical draft (including ordered IDs) plus the exact selected file
  // metadata; readback supplies and checks the new ID separately.
  const values=['flaremail-web-forward-copy-v1',await contentDigest(before),file.filename,file.contentType,String(file.size),file.sha256];
  return hash(values.map(v=>length(v)+':'+v).join(''));
}
// These commits preserve the authoritative lineage and immutable body
// generation as well as every canonical recipient/attachment field. For
// server-assigned add IDs, commit the pre-add canonical draft + exact file
// metadata; after readback, verify the new final ID separately.
async function readyFileCommitment(c:Canonical,lineage:WebDraftLineage,bodyRevision:string|null,change:ReadyFileEdit){
  const fields=['flaremail-web-ready-file-v1',lineage,bodyRevision,change.action,await contentDigest(c),
    ...(change.action==='add'?[change.filename,change.contentType,String(change.size),change.sha256]:[change.attachmentId])];
  return hash(fields.map(v=>v===null?'-:':length(v)+':'+v).join(''));
}
function sameSavedSnapshot(before:WebTypedDraft,expected:WebTypedDraft){
  return before.ownerUserId===expected.ownerUserId&&same(before.target,expected.target)&&before.revision===expected.revision&&before.updatedAt===expected.updatedAt&&
    before.bodyRevision===expected.bodyRevision&&before.attachmentRevision===expected.attachmentRevision&&before.lineage===expected.lineage&&
    same(before.content,expected.content)&&same(before.attachments,expected.attachments);
}
export type WebReadyFileChange={action:'add';filename:string;contentType:string;bytes:Uint8Array}|{action:'rename';attachmentId:string;filename:string}|{action:'remove';attachmentId:string};
export const webReadyFileName=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v===sanitizeFilename(v)&&length(v)<=255&&!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(v);
const validMime=(v:unknown):v is string=>whole(/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u,v)&&v.length<=127;
export const webReadyFileMime=(value:string)=>{const normalized=value.trim().toLowerCase();return validMime(normalized)?normalized:'application/octet-stream';};
export type WebReadyFileIntent={action:'add';file:File}|{action:'rename';attachmentId:string;filename:string}|{action:'remove';attachmentId:string};
/** Prepare one explicit ready-file action against the editor's own saved
 * typed draft. Never adopt another editor's newer current state. Uses the
 * existing binary-framed composition operation, without a legacy upload. */
export async function prepareWebReadyFileChange(mode:WebSendMode,expectedDestination:WebTypedDraft,change:WebReadyFileChange,addresses:readonly DirectoryAddress[],api:API=requestWebTypedDraft):Promise<Plan>{
  mode=requireWebModernDraftMode(mode);const user=owner(mode);addresses=structuredClone(addresses);
  const expected=structuredClone(expectedDestination);
  if(expected.ownerUserId!==user||!draftId(expected.target.id))invalid();
  let edit:ReadyFileEdit,payload=new Uint8Array(0);
  if(change.action==='add'){
    if(!webReadyFileName(change.filename)||!validMime(change.contentType)||!(change.bytes instanceof Uint8Array)||change.bytes.byteLength>8*1024*1024)invalid();
    // Copy the supplied buffer before any await; the caller may mutate its
    // file buffer while a fresh destination is read.
    payload=new Uint8Array(change.bytes);
    const {filename,contentType}=change;
    edit={action:'add',filename,contentType,size:payload.byteLength,sha256:await hashBytes(payload.buffer)};
  }else if(change.action==='rename'){
    if(!id(change.attachmentId)||!webReadyFileName(change.filename))invalid();edit={action:'rename',attachmentId:change.attachmentId,filename:change.filename};
  }else if(change.action==='remove'){
    if(!id(change.attachmentId))invalid();edit={action:'remove',attachmentId:change.attachmentId};
  }else invalid();
  const before=await readWebTypedDraft(mode,expected.target.id,addresses,api);
  if(!sameSavedSnapshot(before,expected)||before.attachmentRevision>=Number.MAX_SAFE_INTEGER)invalid();
  const previous=before.content.attachments;
  let final=previous;
  if(edit.action==='add'){
    if(previous.length>=10||previous.reduce((n,f)=>n+f.size,edit.size)>12*1024*1024)invalid();
  }else{
    const change=edit,selected=previous.find(f=>f.id===change.attachmentId);
    if(!selected||change.action==='rename'&&selected.filename===change.filename)invalid();
    final=change.action==='remove'?previous.filter(f=>f.id!==selected.id):previous.map(f=>f.id===selected.id?{...f,filename:change.filename}:f);
  }
  const operationId=newOperation(),kind=edit.action==='add'?'file-add':edit.action==='rename'?'file-rename':'file-remove';
  const plan=freeze({kind,ownerUserId:user,issuedSchema:mode.schemaVersion,draftId:before.target.id,expectedAddressId:before.target.addressId,expectedDomainId:before.target.domainId,operationId} as const);
  const metadata=encoder.encode(JSON.stringify({ownerUserId:user,target:before.target,revision:before.revision,operationId,expectedUpdatedAt:before.updatedAt,
    bodyRevision:before.bodyRevision,attachmentRevision:before.attachmentRevision,attachments:previous,change:edit}));
  if(metadata.length>16*1024)invalid();
  const frame=new Uint8Array(4+metadata.length+payload.byteLength);
  new DataView(frame.buffer).setUint32(0,metadata.length,false);frame.set(metadata,4);frame.set(payload,4+metadata.length);
  plans.set(plan,{bytes:frame.buffer,expected:{...before.content,attachments:final},before,fileEdit:freeze(edit)});return plan;
}
// Forward uses the same durable typed draft proof, not a new store or a
// legacy client-composed source. Only server lineage56 can later authorize
// real send. This first tranche does not copy original attachments.
type ForwardTarget=Readonly<{entityKind:'inbound';folder:'inbox';id:string;addressId:string;domainId:string}|{entityKind:'message';folder:'sent';id:string;addressId:string;domainId:string}>;
export type WebForwardChoice=Readonly<{ownerUserId:string;target:ForwardTarget;revision:string;subject:string;from:Choice}>;
export type WebForwardPreview=Readonly<{choice:WebForwardChoice;subject:string;body:string}>;
// This binding is an editor UX restriction, not server authorization.
// A durable recovery/reopened draft never creates the source-file grant.
export type WebForwardBinding=Readonly<{source:WebForwardChoice;draftId:string;ownerUserId:string}>;
export type WebForwardFileChoice=Readonly<{binding:WebForwardBinding;attachment:FilePin;copyRevision:string}>;
const forwardBindings=new WeakMap<WebForwardBinding,Set<string>>();
const forwardFileChoices=new WeakSet<WebForwardFileChoice>();
const copyRevision=(v:unknown):v is string=>whole(/^fc1\.[a-f0-9]{64}$/u,v);

const forwardChoices=new WeakSet<WebForwardChoice>();
const forwardPreviews=new WeakMap<WebForwardPreview,{expected:Canonical;candidateDigest:string}>();
function forwardOwner(mode:WebSendMode){const m=requireWebModernDraftMode(mode);if(m.schemaVersion!==56)invalid();return owner(m);}
export async function selectWebForwardDraft(mode:WebSendMode,message:MailMessage,addresses:readonly DirectoryAddress[],api:API=requestWebTypedDraft):Promise<WebForwardChoice>{
  const user=forwardOwner(mode);message=structuredClone(message);addresses=structuredClone(addresses);
  const inbox=message.entityKind==='inbound'&&message.source==='inbound'&&message.folder==='inbox'&&id(message.id)&&message.id.startsWith('email:');
  const sent=message.entityKind==='message'&&message.source==='workspace'&&message.folder==='sent'&&draftId(message.id);
  if((!inbox&&!sent)||message.archivedAt||message.quarantinedAt||message.ownerUserId!==undefined&&message.ownerUserId!==user)invalid();
  const a=scopedAddress(addresses,inbox?message.recipientAddressId:message.senderAddressId);
  const target:ForwardTarget=inbox?{entityKind:'inbound',folder:'inbox',id:message.id,addressId:a.id,domainId:a.domainId}:{entityKind:'message',folder:'sent',id:message.id,addressId:a.id,domainId:a.domainId};
  const r=await api(root+'/selection',json({ownerUserId:user,target}));
  if(!exact(r,['version','ownerUserId','target','revision','subject','archivedAt','from','attachments'])||r.version!==1||r.ownerUserId!==user||!same(r.target,target)||!sha(r.revision)||r.archivedAt!==null||
    !clean(r.subject,MAIL_LIMITS.subject)||/[\p{Cc}]/u.test(r.subject)||!choice(r.from)||!r.from.canSend||r.from.addressId!==a.id||r.from.domainId!==a.domainId||r.from.email!==a.email||!files(r.attachments))invalid();
  const selected=freeze({ownerUserId:user,target,revision:r.revision,subject:r.subject,from:structuredClone(r.from)});forwardChoices.add(selected);return selected;
}
const forwardCommand=(choice:WebForwardChoice)=>({ownerUserId:choice.ownerUserId,target:choice.target,revision:choice.revision,mode:'forward',includeText:true,attachments:[]});
function forwardCandidateDigest(c:WebForwardChoice,subject:string,body:string){
  const t=c.target,f=c.from;
  return hash(['flaremail-candidate-v1',c.ownerUserId,t.entityKind,t.id,t.folder,t.addressId,t.domainId,c.revision,'forward','1',f.addressId,f.domainId,f.name,f.email,f.canSend?'1':'0',f.canReceive?'1':'0','0','0',subject,body,null,null,'0'].map(v=>v===null?'-:':length(v)+':'+v).join(''));
}
/** Explicit quote preview only. No inferred recipients, RFC thread fields,
 * original files, or automatic creation. The one-use preview is consumed
 * by the separately confirmed plan below. */
export async function previewWebForwardDraft(mode:WebSendMode,selected:WebForwardChoice,api:API=requestWebTypedDraft):Promise<WebForwardPreview>{
  if(!forwardChoices.has(selected)||forwardOwner(mode)!==selected.ownerUserId)invalid();
  const command=forwardCommand(selected),r=await api(root+'/preview',json(command));
  if(!exact(r,['version','ownerUserId','target','revision','mode','includeText','localOnly','draft'])||r.version!==1||r.ownerUserId!==selected.ownerUserId||!same(r.target,selected.target)||r.revision!==selected.revision||r.mode!=='forward'||r.includeText!==true||r.localOnly!==true)invalid();
  const d=r.draft,expectedSubject=selected.subject.toLowerCase().startsWith('fwd:')?selected.subject:'Fwd: '+selected.subject;
  if(!exact(d,['from','to','cc','subject','body','inReplyTo','references','attachments'])||!same(d.from,selected.from)||!Array.isArray(d.to)||d.to.length||!Array.isArray(d.cc)||d.cc.length||
    !clean(d.subject,MAIL_LIMITS.subject)||d.subject!==expectedSubject||!clean(d.body,1024*1024)||!d.body.startsWith('\n\n---------- Forwarded message ----------\n')||
    d.inReplyTo!==null||d.references!==null||!Array.isArray(d.attachments)||d.attachments.length)invalid();
  const preview=freeze({choice:selected,subject:d.subject,body:d.body});
  const expected:Canonical={from:selected.from,to:[],cc:[],bcc:[],replyTo:[],subject:d.subject,body:d.body,attachments:[],inReplyTo:null,references:null};
  forwardPreviews.set(preview,{expected:freeze(expected),candidateDigest:await forwardCandidateDigest(selected,d.subject,d.body)});return preview;
}
export function cancelWebForwardPreview(preview:WebForwardPreview){forwardPreviews.delete(preview);}
export function prepareWebForwardCreate(mode:WebSendMode,preview:WebForwardPreview):Plan{
  const entry=forwardPreviews.get(preview);if(!entry)invalid();forwardPreviews.delete(preview);
  const c=preview.choice,user=forwardOwner(mode);if(c.ownerUserId!==user)invalid();
  const operationId=newOperation(),plan=freeze({kind:'forward-create' as const,ownerUserId:user,issuedSchema:56,draftId:null,expectedAddressId:c.target.addressId,expectedDomainId:c.target.domainId,operationId});
  const bytes=JSON.stringify({...forwardCommand(c),operationId,candidateDigest:entry.candidateDigest});
  plans.set(plan,{bytes,expected:entry.expected,forwardSource:c});return plan;
}
function usableBinding(mode:WebSendMode,binding:WebForwardBinding){
  const attempted=forwardBindings.get(binding);
  if(!attempted||forwardOwner(mode)!==binding.ownerUserId||binding.source.ownerUserId!==binding.ownerUserId||!draftId(binding.draftId))invalid();
  return attempted;
}
/** Only the explicit original file currently visible to this editor may be
 * verified, and no client download URL or file bytes are used. */
export async function selectWebForwardFile(mode:WebSendMode,binding:WebForwardBinding,visible:MailAttachmentSummary,api:API=requestWebTypedDraft):Promise<WebForwardFileChoice>{
  const attempted=usableBinding(mode,binding);visible=structuredClone(visible);
  if(!id(visible.id)||attempted.has(visible.id)||visible.inline!==false||visible.contentId!=null||visible.disposition==='inline'||visible.state!==undefined&&visible.state!=='ready'||
    !clean(visible.filename,MAIL_LIMITS.filename)||!visible.filename||!count(visible.size)||visible.size>8*1024*1024||typeof visible.contentType!=='string'||
    visible.sha256!=null&&!sha(visible.sha256))invalid();
  const c=binding.source,r=await api(root+'/attachments/copy/selection',json({ownerUserId:binding.ownerUserId,target:c.target,revision:c.revision,attachmentId:visible.id}));
  if(!exact(r,['version','ownerUserId','target','revision','attachment','copyRevision'])||r.version!==1||r.ownerUserId!==binding.ownerUserId||!same(r.target,c.target)||r.revision!==c.revision||
    !file(r.attachment)||r.attachment.id!==visible.id||r.attachment.filename!==visible.filename||r.attachment.contentType!==visible.contentType||r.attachment.size!==visible.size||
    visible.sha256!=null&&r.attachment.sha256!==visible.sha256||!copyRevision(r.copyRevision)||attempted.has(visible.id))invalid();
  const selected=freeze({binding,attachment:structuredClone(r.attachment),copyRevision:r.copyRevision});forwardFileChoices.add(selected);return selected;
}
/** Read current destination before creating a separately confirmed one-use
 * file-copy plan. No prior draft edits, recipient changes or file writes are
 * inferred or applied here. */
export async function prepareWebForwardCopy(mode:WebSendMode,selected:WebForwardFileChoice,expectedDestination:WebTypedDraft,addresses:readonly DirectoryAddress[],api:API=requestWebTypedDraft):Promise<Plan>{
  if(!forwardFileChoices.has(selected))invalid();forwardFileChoices.delete(selected);
  const b=selected.binding,c=b.source,attempted=usableBinding(mode,b),expected=structuredClone(expectedDestination);
  if(attempted.has(selected.attachment.id)||expected.ownerUserId!==b.ownerUserId||expected.target.id!==b.draftId||expected.lineage!=='forward')invalid();
  const before=await readWebTypedDraft(mode,b.draftId,addresses,api);
  // A fresh authoritative row is not permission to silently replace the
  // editor's just-saved snapshot with another client's newer draft. Caller
  // must supply the exact observed saved destination, including all roles,
  // body and ordered pins. Backend still enforces the final D1/R2 CAS.
  if(!sameSavedSnapshot(before,expected)||
    before.lineage!=='forward'||before.target.id!==b.draftId||before.target.addressId!==c.target.addressId||before.target.domainId!==c.target.domainId||
    before.content.inReplyTo!==null||before.content.references!==null||before.attachmentRevision>=Number.MAX_SAFE_INTEGER||
    before.content.attachments.length>=10||before.content.attachments.reduce((n,f)=>n+f.size,selected.attachment.size)>12*1024*1024||attempted.has(selected.attachment.id))invalid();
  const operationId=newOperation(),plan=freeze({kind:'forward-copy' as const,ownerUserId:b.ownerUserId,issuedSchema:56,draftId:b.draftId,expectedAddressId:before.target.addressId,expectedDomainId:before.target.domainId,operationId});
  const bytes=JSON.stringify({ownerUserId:b.ownerUserId,target:before.target,revision:before.revision,expectedUpdatedAt:before.updatedAt,bodyRevision:before.bodyRevision,
    attachmentRevision:before.attachmentRevision,attachments:before.content.attachments,source:{target:c.target,revision:c.revision,attachment:selected.attachment,copyRevision:selected.copyRevision},operationId,confirm:true});
  plans.set(plan,{bytes,expected:before.content,before,copy:selected});return plan;
}
export type WebTypedDraftPreparation={kind:'unchanged';draft:WebTypedDraft}|{kind:'planned';plan:Plan};
/** Read-only preparation; user gesture invokes the separately one-shot write.
 * No operation is issued for an unchanged exact draft. */
export type WebTypedDraftIntent='manual-new'|'existing-draft';
export async function prepareWebTypedDraft(mode:WebSendMode,intent:WebTypedDraftIntent,input:ComposeInput,addresses:readonly DirectoryAddress[],api:API=requestWebTypedDraft):Promise<WebTypedDraftPreparation>{
  input=structuredClone(input);addresses=structuredClone(addresses);mode=requireWebModernDraftMode(mode);
  // The caller must explicitly declare a New Compose gesture. Empty RFC
  // state or a missing ID is never enough to reclassify a legacy forward or
  // reply as manual. Existing edit intent requires an actual saved draft.
  if(intent!=='manual-new'&&intent!=='existing-draft'||(intent==='manual-new'?input.draftId!==undefined:!draftId(input.draftId)))invalid();
  const user=owner(mode),desired=visible(input),a=scopedAddress(addresses,input.senderAddressId),operationId=newOperation();
  if(intent==='manual-new'){
    if(input.expectedUpdatedAt||input.bodyRevision||input.attachmentRevision||input.attachments?.length||input.inReplyTo||input.references||input.messageId||desired.replyTo.length||input.forwardAttachmentCandidates?.length)invalid();
    const r=await api(root+'/create/senders',{method:'GET'});
    if(!exact(r,['version','ownerUserId','senders'])||r.version!==1||r.ownerUserId!==user||!Array.isArray(r.senders)||r.senders.length>100||
      !r.senders.every(v=>exact(v,['addressId','domainId','name','email','revision'])&&id(v.addressId)&&id(v.domainId)&&mailbox({name:v.name,email:v.email})&&sha(v.revision)))invalid();
    const choices=r.senders.filter(v=>v.addressId===a.id&&v.domainId===a.domainId&&v.email===a.email);
    if(choices.length!==1||new Set(r.senders.map(v=>v.addressId)).size!==r.senders.length)invalid();
    const selected=choices[0] as {addressId:string;domainId:string;name:string;email:string;revision:string};
    const expected={from:{addressId:selected.addressId,domainId:selected.domainId,name:selected.name,email:selected.email,canSend:true,canReceive:false},...desired,attachments:[],inReplyTo:null,references:null};
    const bytes=JSON.stringify({ownerUserId:user,operationId,from:selected,to:desired.to,cc:desired.cc,bcc:desired.bcc,subject:desired.subject,body:desired.body});
    const plan=freeze({kind:'create' as const,ownerUserId:user,issuedSchema:mode.schemaVersion,draftId:null,expectedAddressId:a.id,expectedDomainId:a.domainId,operationId});
    plans.set(plan,{bytes,expected});return {kind:'planned',plan};
  }
  if(!draftId(input.draftId))invalid();
  const before=await readWebTypedDraft(mode,input.draftId,addresses,api),c=before.content;
  // An omitted field is not permission to clear or reconstruct it. In
  // particular, selection only attests Bcc presence; preserve Bcc unless
  // the caller supplies an explicit replacement from the editor.
  if(input.to===undefined&&input.toEmail===undefined)desired.to=c.to;
  if(input.cc===undefined)desired.cc=c.cc;
  if(input.bcc===undefined)desired.bcc=c.bcc;
  if(input.replyTo===undefined)desired.replyTo=c.replyTo;
  validateRoles(desired);
  if(input.expectedUpdatedAt!==before.updatedAt||(input.bodyRevision??null)!==before.bodyRevision||(input.attachmentRevision??0)!==before.attachmentRevision||!same(attachmentPins(input.attachments??[]),c.attachments)||
    (input.inReplyTo??null)!==c.inReplyTo||(input.references??null)!==c.references||input.messageId)invalid();
  const from=before.options.find(v=>v.addressId===a.id&&v.domainId===a.domainId&&v.email===a.email&&v.canSend);if(!from)invalid();
  const patch:Record<string,unknown>={};
  for(const k of ['subject','body','to','cc','bcc'] as const)if(!same(desired[k],c[k]))patch[k]=desired[k];
  if(from.addressId!==c.from.addressId)patch.senderAddressId=from.addressId;
  if(!same(desired.replyTo,c.replyTo)){
    if(!desired.replyTo.length)patch.replyToAddressId=null;
    else{
      const selected=before.options.find(v=>v.canReceive&&same({name:v.name,email:v.email},desired.replyTo[0]));
      if(!selected)invalid();patch.replyToAddressId=selected.addressId;
    }
  }
  if(!Object.keys(patch).length)return {kind:'unchanged',draft:before};
  const expected={...c,...desired,from};
  const bytes=JSON.stringify({ownerUserId:user,target:before.target,revision:before.revision,operationId,expectedUpdatedAt:before.updatedAt,bodyRevision:before.bodyRevision,attachmentRevision:before.attachmentRevision,attachmentIds:c.attachments.map(f=>f.id),patch});
  const plan=freeze({kind:'patch' as const,ownerUserId:user,issuedSchema:mode.schemaVersion,draftId:before.target.id,expectedAddressId:a.id,expectedDomainId:a.domainId,operationId});
  plans.set(plan,{bytes,expected,before});return {kind:'planned',plan};
}

export type WebTypedDraftProof=Readonly<{version:1;kind:'create'|'patch'|'forward-create'|'forward-copy'|ReadyFileKind|'failed-abandon';ownerUserId:string;issuedSchema:number;draftId:string|null;addressId:string;domainId:string;operationId:string;requestSha256:string;expectedDraftSha256:string;attachmentRevision:number;previousUpdatedAt:string|null}>;
const isProof=(v:unknown):v is WebTypedDraftProof=>exact(v,['version','kind','ownerUserId','issuedSchema','draftId','addressId','domainId','operationId','requestSha256','expectedDraftSha256','attachmentRevision','previousUpdatedAt'])&&v.version===1&&id(v.ownerUserId)&&count(v.issuedSchema)&&v.issuedSchema>=53&&v.issuedSchema<=56&&id(v.addressId)&&id(v.domainId)&&op(v.operationId)&&sha(v.requestSha256)&&sha(v.expectedDraftSha256)&&count(v.attachmentRevision)&&
  (v.kind==='create'||v.kind==='forward-create'&&v.issuedSchema===56?v.draftId===null&&v.attachmentRevision===0&&v.previousUpdatedAt===null:
    (v.kind==='patch'||(v.kind==='forward-copy'&&v.issuedSchema===56||readyFileKind(v.kind)||v.kind==='failed-abandon')&&v.attachmentRevision<Number.MAX_SAFE_INTEGER)&&draftId(v.draftId)&&iso(v.previousUpdatedAt));
const createKind=(kind:WebTypedDraftProof['kind'])=>kind==='create'||kind==='forward-create';
const expectedLineage=(kind:WebTypedDraftProof['kind'])=>kind==='forward-create'?'forward':'manual';
type StorageLike=Pick<Storage,'length'|'key'|'getItem'|'setItem'|'removeItem'>;
const settled=new WeakSet<WebTypedDraftProof>();
export function webTypedDraftStore(storage:StorageLike){
  const prefix=(o:string)=>'flaremail:typed-draft:v1:'+encodeURIComponent(o)+':';
  const key=(p:WebTypedDraftProof)=>prefix(p.ownerUserId)+encodeURIComponent(p.draftId??'new')+':'+p.operationId;
  const list=(o:string)=>{if(!id(o)||storage.length>10000)invalid();const out:WebTypedDraftProof[]=[];
    for(let i=0;i<storage.length;i++){const k=storage.key(i);if(!k?.startsWith(prefix(o)))continue;const raw=storage.getItem(k);if(!raw||raw.length>2048)invalid();let p:unknown;try{p=JSON.parse(raw);}catch{invalid();}if(!isProof(p)||p.ownerUserId!==o||key(p)!==k)invalid();out.push(Object.freeze(p));if(out.length>32)invalid();}
    return out;
  };
  const blocks=(p:WebTypedDraftProof,draft:string|null)=>p.draftId===draft||p.draftId===null;
  return {list,blocked(o:string,draft:string|null){return list(o).some(p=>blocks(p,draft));},
    remember(p:WebTypedDraftProof){if(!isProof(p))return false;const previous=list(p.ownerUserId);if(previous.length>=32||previous.some(v=>blocks(v,p.draftId))||storage.getItem(key(p))!==null)return false;const raw=JSON.stringify(p);storage.setItem(key(p),raw);return storage.getItem(key(p))===raw;},
    dismiss(p:WebTypedDraftProof){if(!settled.has(p))invalid();if(storage.getItem(key(p))===JSON.stringify(p))storage.removeItem(key(p));}};
}
export type WebTypedDraftResult={kind:'saved';proof:WebTypedDraftProof;draft:WebTypedDraft;forwardBinding?:WebForwardBinding}|{kind:'lookup-only';proof:WebTypedDraftProof}|{kind:'committed-inactive';proof:WebTypedDraftProof;id:string};
async function readCopyResult(mode:WebSendMode,p:WebTypedDraftProof,response:unknown,addresses:readonly DirectoryAddress[],api:API,current:()=>boolean):Promise<WebTypedDraftResult>{
  if(p.kind!=='forward-copy'||p.issuedSchema!==56||mode.schemaVersion!==56||!p.draftId||!exact(response,['operation']))invalid();
  const r=response.operation;
  if(!exact(r,['version','outcome','ownerUserId','entityKind','folder','attachmentRevision','operationId','requestSha256','id','updatedAt','bodyRevision','expiresAt','action','attachmentId'])||
    r.version!==1||r.outcome!=='committed'||r.ownerUserId!==p.ownerUserId||r.entityKind!=='draft'||r.folder!=='drafts'||r.operationId!==p.operationId||r.requestSha256!==p.requestSha256||
    r.id!==p.draftId||!iso(r.updatedAt)||Date.parse(r.updatedAt)<=Date.parse(p.previousUpdatedAt!)||!(r.bodyRevision===null||id(r.bodyRevision))||r.attachmentRevision!==p.attachmentRevision+1||
    r.action!=='add'||!uuid(r.attachmentId)||r.expiresAt!==Number(p.operationId.slice(0,10))+86400)invalid();
  const d=await readWebTypedDraft(mode,p.draftId,addresses,api),last=d.content.attachments.at(-1);
  if(d.lineage!=='forward'||d.target.addressId!==p.addressId||d.target.domainId!==p.domainId||d.updatedAt!==r.updatedAt||d.bodyRevision!==r.bodyRevision||d.attachmentRevision!==r.attachmentRevision||
    !last||last.id!==r.attachmentId||d.content.inReplyTo!==null||d.content.references!==null||
    await copyCommitment({...d.content,attachments:d.content.attachments.slice(0,-1)},last)!==p.expectedDraftSha256||!current())invalid();
  settled.add(p);return {kind:'saved',proof:p,draft:d};
}
async function readReadyFileResult(mode:WebSendMode,p:WebTypedDraftProof,response:unknown,addresses:readonly DirectoryAddress[],api:API,current:()=>boolean):Promise<WebTypedDraftResult>{
  if(!readyFileKind(p.kind)||mode.schemaVersion!==p.issuedSchema||!p.draftId||!exact(response,['operation']))invalid();
  const r=response.operation,action=p.kind==='file-add'?'add':p.kind==='file-rename'?'rename':'remove';
  if(!exact(r,['version','outcome','ownerUserId','entityKind','folder','attachmentRevision','operationId','requestSha256','id','updatedAt','bodyRevision','expiresAt','action','attachmentId'])||
    r.version!==1||r.outcome!=='committed'||r.ownerUserId!==p.ownerUserId||r.entityKind!=='draft'||r.folder!=='drafts'||r.operationId!==p.operationId||r.requestSha256!==p.requestSha256||
    r.id!==p.draftId||!iso(r.updatedAt)||Date.parse(r.updatedAt)<=Date.parse(p.previousUpdatedAt!)||!(r.bodyRevision===null||id(r.bodyRevision))||r.attachmentRevision!==p.attachmentRevision+1||
    r.action!==action||!id(r.attachmentId)||action==='add'&&!uuid(r.attachmentId)||r.expiresAt!==Number(p.operationId.slice(0,10))+86400)invalid();
  const d=await readWebTypedDraft(mode,p.draftId,addresses,api);
  if(d.target.addressId!==p.addressId||d.target.domainId!==p.domainId||d.updatedAt!==r.updatedAt||d.bodyRevision!==r.bodyRevision||d.attachmentRevision!==r.attachmentRevision)invalid();
  const last=d.content.attachments.at(-1),selected=d.content.attachments.find(f=>f.id===r.attachmentId);
  let c=d.content,edit:ReadyFileEdit;
  if(action==='add'){
    if(!last||last.id!==r.attachmentId)invalid();
    c={...c,attachments:c.attachments.slice(0,-1)};edit={action:'add',filename:last.filename,contentType:last.contentType,size:last.size,sha256:last.sha256};
  }else if(action==='rename'){
    if(!selected)invalid();edit={action:'rename',attachmentId:selected.id,filename:selected.filename};
  }else{
    if(selected)invalid();edit={action:'remove',attachmentId:r.attachmentId};
  }
  if(await readyFileCommitment(c,d.lineage,d.bodyRevision,edit)!==p.expectedDraftSha256||!current())invalid();
  settled.add(p);return {kind:'saved',proof:p,draft:d};
}
async function readResult(mode:WebSendMode,p:WebTypedDraftProof,response:unknown,addresses:readonly DirectoryAddress[],api:API,current:()=>boolean):Promise<WebTypedDraftResult>{
  if(p.kind==='forward-copy')return readCopyResult(mode,p,response,addresses,api,current);
  if(readyFileKind(p.kind))return readReadyFileResult(mode,p,response,addresses,api,current);
  if(!exact(response,['operation']))invalid();const r=response.operation;
  if(!exact(r,['version','outcome','ownerUserId','entityKind','folder','attachmentRevision','operationId','requestSha256','id','updatedAt','bodyRevision','expiresAt',...(createKind(p.kind)?['action']:[])])||r.version!==1||r.outcome!=='committed'||r.ownerUserId!==p.ownerUserId||r.entityKind!=='draft'||r.folder!=='drafts'||r.operationId!==p.operationId||r.requestSha256!==p.requestSha256||r.attachmentRevision!==p.attachmentRevision||!draftId(r.id)||!iso(r.updatedAt)||(r.bodyRevision!==null&&!id(r.bodyRevision))||r.expiresAt!==Number(p.operationId.slice(0,10))+86400||
    (createKind(p.kind)?(r.action!=='create'||!uuid(r.id)):(r.id!==p.draftId||Date.parse(r.updatedAt)<=Date.parse(p.previousUpdatedAt!))))invalid();
  const d=await readWebTypedDraft(mode,r.id,addresses,api);
  if(d.target.addressId!==p.addressId||d.target.domainId!==p.domainId||d.updatedAt!==r.updatedAt||d.bodyRevision!==r.bodyRevision||d.attachmentRevision!==r.attachmentRevision||await contentDigest(d.content)!==p.expectedDraftSha256||(createKind(p.kind)&&p.issuedSchema===56&&d.lineage!==expectedLineage(p.kind)))invalid();
  if(!current())invalid();settled.add(p);return {kind:'saved',proof:p,draft:d};
}
async function readDurableCreation(mode:WebSendMode,p:WebTypedDraftProof,response:unknown,addresses:readonly DirectoryAddress[],api:API,current:()=>boolean):Promise<WebTypedDraftResult>{
  if(!createKind(p.kind)||p.issuedSchema!==56||mode.schemaVersion!==56||
    !exact(response,['version','action','outcome','ownerUserId','id','operationId','requestSha256','kind','draftAvailability'])||
    response.version!==1||response.action!=='draft-lineage-create'||response.outcome!=='committed'||response.ownerUserId!==p.ownerUserId||!uuid(response.id)||
    response.operationId!==p.operationId||response.requestSha256!==p.requestSha256||response.kind!==expectedLineage(p.kind)||
    (response.draftAvailability!=='active'&&response.draftAvailability!=='not-active'))invalid();
  if(response.draftAvailability==='not-active'){
    if(!current())invalid();
    // A durable committed tombstone is neither an active draft nor permission
    // to recreate. Only explicit acknowledgment can dismiss its proof.
    settled.add(p);return {kind:'committed-inactive',proof:p,id:response.id};
  }
  const d=await readWebTypedDraft(mode,response.id,addresses,api);
  if(d.lineage!==expectedLineage(p.kind)||d.target.addressId!==p.addressId||d.target.domainId!==p.domainId||d.attachmentRevision!==p.attachmentRevision||
    await contentDigest(d.content)!==p.expectedDraftSha256||!current())invalid();
  settled.add(p);return {kind:'saved',proof:p,draft:d};
}
export function cancelWebTypedDraft(plan:Plan){plans.delete(plan);}
type Admission=<T>(name:string,run:()=>Promise<T>)=>Promise<T>;
async function browserAdmission<T>(name:string,run:()=>Promise<T>):Promise<T>{
  // No queue: another tab's uncertain create or patch must resolve first.
  // Without browser locking there is no shared-storage atomic admission.
  if(!globalThis.navigator?.locks)invalid();
  return navigator.locks.request(name,{mode:'exclusive',ifAvailable:true},lock=>lock?run():invalid());
}
/** Reuse the same owner-wide admission for legacy rollback writes and
 * real confirmation so a competing typed save cannot race their proof read.
 * A historical browser without Web Locks cannot execute modern typed writes;
 * legacy-only callers may retain that older behavior. */
export async function withWebDraftMutationLock<T>(ownerUserId:string,requireLock:boolean,run:()=>Promise<T>):Promise<T>{
  if(!id(ownerUserId))invalid();
  if(!globalThis.navigator?.locks){if(requireLock)invalid();return run();}
  return browserAdmission('flaremail:typed-draft-write:'+encodeURIComponent(ownerUserId),run);
}
export async function commitWebTypedDraft(mode:WebSendMode,plan:Plan,store:Pick<ReturnType<typeof webTypedDraftStore>,'remember'>,addresses:readonly DirectoryAddress[],api:API=requestWebTypedDraft,current:()=>boolean=()=>true,admit:Admission=browserAdmission):Promise<WebTypedDraftResult>{
  const entry=plans.get(plan);if(!entry)invalid();plans.delete(plan);
  mode=requireWebModernDraftMode(mode);addresses=structuredClone(addresses);
  if(owner(mode)!==plan.ownerUserId||mode.schemaVersion!==plan.issuedSchema)invalid();
  const p=freeze({version:1 as const,kind:plan.kind,ownerUserId:plan.ownerUserId,issuedSchema:plan.issuedSchema,draftId:plan.draftId,addressId:plan.expectedAddressId,domainId:plan.expectedDomainId,operationId:plan.operationId,requestSha256:typeof entry.bytes==='string'?await hash(entry.bytes):await hashBytes(entry.bytes),expectedDraftSha256:entry.copy?await copyCommitment(entry.expected,entry.copy.attachment):entry.fileEdit&&entry.before?await readyFileCommitment(entry.expected,entry.before.lineage,entry.before.bodyRevision,entry.fileEdit):await contentDigest(entry.expected),attachmentRevision:entry.before?.attachmentRevision??0,previousUpdatedAt:entry.before?.updatedAt??null});
  return admit('flaremail:typed-draft-write:'+encodeURIComponent(p.ownerUserId),async()=>{
    const attempted=entry.copy?usableBinding(mode,entry.copy.binding):undefined;
    if(!current()||entry.copy&&attempted?.has(entry.copy.attachment.id)||!store.remember(p))invalid();
    // Once the proof is persisted, do not admit a second copy of this
    // original file in this binding, even if the network result is unknown.
    if(entry.copy)attempted!.add(entry.copy.attachment.id);
    const checked:API=async(path,init)=>{if(!current())invalid();const result=await api(path,init);if(!current())invalid();return result;};
    const path=readyFileKind(plan.kind)?root+'/attachments':plan.kind==='forward-copy'?root+'/attachments/copy':plan.kind==='forward-create'?root+'/create/from-source':plan.kind==='create'?root+'/create':root;
    try{
      const result=await readResult(mode,p,await checked(path,{method:plan.kind==='patch'?'PATCH':'POST',headers:{'content-type':entry.fileEdit?'application/octet-stream':'application/json'},body:entry.bytes}),addresses,checked,current);
      if(result.kind==='saved'&&plan.kind==='forward-create'&&entry.forwardSource&&current()){
        const binding=freeze({source:entry.forwardSource,draftId:result.draft.target.id,ownerUserId:p.ownerUserId});
        forwardBindings.set(binding,new Set());return {...result,forwardBinding:binding};
      }
      return result;
    }catch{return {kind:'lookup-only',proof:p};}
  });
}
export async function lookupWebTypedDraft(mode:WebSendMode,p:WebTypedDraftProof,addresses:readonly DirectoryAddress[],api:API=requestWebTypedDraft,current:()=>boolean=()=>true):Promise<WebTypedDraftResult>{
  mode=requireWebModernDraftMode(mode);addresses=structuredClone(addresses);
  if(!isProof(p)||owner(mode)!==p.ownerUserId||!current())invalid();
  // Failed-file recovery has a different readback and never produces a
  // normal typed draft, even if its metadata gate becomes clear.
  if(p.kind==='failed-abandon')return {kind:'lookup-only',proof:p};
  if((p.issuedSchema===56||readyFileKind(p.kind))&&mode.schemaVersion!==p.issuedSchema)return {kind:'lookup-only',proof:p};
  const checked:API=async(path,init)=>{if(!current())invalid();const result=await api(path,init);if(!current())invalid();return result;};
  const durable=createKind(p.kind)&&p.issuedSchema===56;
  const path=durable?lineageRoot+'/create/operation':createKind(p.kind)?root+'/create':(p.kind==='forward-copy'||readyFileKind(p.kind)?root+'/attachments':root)+'?entityKind=draft&folder=drafts&id='+p.draftId;
  try{
    const result=await checked(path,{method:'GET',headers:{'x-composition-operation-id':p.operationId,'x-composition-request-sha256':p.requestSha256}});
    return await (durable?readDurableCreation:readResult)(mode,p,result,addresses,checked,current);
  }
  catch{return {kind:'lookup-only',proof:p};}
}


// Failed historical metadata recovery shares the exact owner proof/lock,
// but deliberately has its own plan and result. A clear recovery selection
// is NOT a ready-file proof, normal draft selection or send authority.
type FailedFileSummary=Readonly<{id:string;filename:string;contentType:string;size:number}>;
export type WebFailedFileRecovery=Readonly<{version:1;ownerUserId:string;target:WebSendTarget;schemaVersion:number;revision:string;updatedAt:string;bodyRevision:string|null;
  attachmentRevision:number;readyCount:number;failed:readonly FailedFileSummary[];status:'failed'|'clear'|'uploading'}>;
const recoverySelections=new WeakSet<WebFailedFileRecovery>();
const verifiedRecoveryTargets=new WeakSet<WebFailedFileRecovery>();
const failedSummary=(v:unknown):v is FailedFileSummary=>exact(v,['id','filename','contentType','size'])&&draftId(v.id)&&webReadyFileName(v.filename)&&validMime(v.contentType)&&count(v.size)&&v.size<=8*1024*1024;
async function readWebFailedRecoveryTarget(mode:WebSendMode,target:WebSendTarget,api:API):Promise<WebFailedFileRecovery>{
  const user=owner(mode);target=structuredClone(target);
  if(!exact(target,['entityKind','folder','id','addressId','domainId'])||target.entityKind!=='draft'||target.folder!=='drafts'||!draftId(target.id)||!draftId(target.addressId)||!draftId(target.domainId))invalid();
  const d=await api(root+'/attachments/recovery/selection',json({ownerUserId:user,target}));
  if(!exact(d,['version','ownerUserId','target','schemaVersion','revision','updatedAt','bodyRevision','attachmentRevision','readyCount','failed','status'])||
    d.version!==1||d.ownerUserId!==user||!same(d.target,target)||d.schemaVersion!==mode.schemaVersion||!whole(/^fr1\.[a-f0-9]{64}$/u,d.revision)||
    !iso(d.updatedAt)||!(d.bodyRevision===null||draftId(d.bodyRevision))||!count(d.attachmentRevision)||d.attachmentRevision>=Number.MAX_SAFE_INTEGER||
    !count(d.readyCount)||d.readyCount>10||!Array.isArray(d.failed)||d.failed.length+d.readyCount>10||!d.failed.every(failedSummary)||
    new Set(d.failed.map(f=>f.id)).size!==d.failed.length||
    (d.failed.length?d.status!=='failed':d.status!=='clear'&&d.status!=='uploading'))invalid();
  const value=freeze(structuredClone(d)) as WebFailedFileRecovery;
  recoverySelections.add(value);verifiedRecoveryTargets.add(value);return value;
}
/** Only after an explicit current Drafts row selection; no inferred origin
 * from a body error, incomplete file ID, or a previous browser's proof. */
export function selectWebFailedFileRecovery(mode:WebSendMode,message:MailMessage,addresses:readonly DirectoryAddress[],api:API=requestWebTypedDraft){
  mode=requireWebModernDraftMode(mode);message=structuredClone(message);addresses=structuredClone(addresses);
  if(message.folder!=='drafts'||message.source!=='workspace'||message.entityKind!==undefined&&message.entityKind!=='draft'||message.archivedAt||!draftId(message.id))invalid();
  const selected=scopedAddress(addresses,message.senderAddressId);
  return readWebFailedRecoveryTarget(mode,targetFor(message.id,{addressId:selected.id,domainId:selected.domainId}),api);
}
/** Explicit read-only refresh of a target previously verified by this
 * client. Does not bypass the shared pending-proof write admission. */
export function refreshWebFailedFileRecovery(mode:WebSendMode,previous:WebFailedFileRecovery,api:API=requestWebTypedDraft){
  mode=requireWebModernDraftMode(mode);
  if(!verifiedRecoveryTargets.has(previous)||owner(mode)!==previous.ownerUserId||mode.schemaVersion!==previous.schemaVersion)invalid();
  return readWebFailedRecoveryTarget(mode,previous.target,api);
}
export type WebFailedFileAbandonPlan=Readonly<{ownerUserId:string;schemaVersion:number;draftId:string;operationId:string}>;
const abandonPlans=new WeakMap<WebFailedFileAbandonPlan,{bytes:string;selection:WebFailedFileRecovery;attachmentId:string;remaining:readonly FailedFileSummary[]}>();
/** One explicitly selected failed row, once per exact selection. Uploading,
 * already clear, forged and other-owner selections cannot issue a plan. */
export function prepareWebFailedFileAbandon(mode:WebSendMode,selection:WebFailedFileRecovery,attachmentId:string):WebFailedFileAbandonPlan{
  mode=requireWebModernDraftMode(mode);
  if(!recoverySelections.has(selection)||owner(mode)!==selection.ownerUserId||mode.schemaVersion!==selection.schemaVersion||selection.status!=='failed'||
    !selection.failed.some(f=>f.id===attachmentId))invalid();
  recoverySelections.delete(selection);
  const operationId=newOperation(),plan=freeze({ownerUserId:selection.ownerUserId,schemaVersion:selection.schemaVersion,draftId:selection.target.id,operationId});
  const bytes=JSON.stringify({ownerUserId:selection.ownerUserId,target:selection.target,schemaVersion:selection.schemaVersion,revision:selection.revision,expectedUpdatedAt:selection.updatedAt,
    bodyRevision:selection.bodyRevision,attachmentRevision:selection.attachmentRevision,attachmentId,operationId,confirm:true});
  abandonPlans.set(plan,{bytes,selection,attachmentId,remaining:selection.failed.filter(f=>f.id!==attachmentId)});return plan;
}
export function cancelWebFailedFileAbandon(plan:WebFailedFileAbandonPlan){abandonPlans.delete(plan);}
async function failedRecoveryCommitment(schema:number,bodyRevision:string|null,readyCount:number,remaining:readonly FailedFileSummary[],attachmentId:string){
  return hash(['flaremail-web-failed-abandon-v1',String(schema),bodyRevision,String(readyCount),remaining.length?'failed':'clear',attachmentId,String(remaining.length),
    ...remaining.flatMap(f=>[f.id,f.filename,f.contentType,String(f.size)])].map(v=>v===null?'-:':length(v)+':'+v).join(''));
}
export type WebFailedFileAbandonResult={kind:'recovered';proof:WebTypedDraftProof;selection:WebFailedFileRecovery}|{kind:'lookup-only';proof:WebTypedDraftProof};
async function readFailedAbandonResult(mode:WebSendMode,p:WebTypedDraftProof,response:unknown,api:API,current:()=>boolean):Promise<WebFailedFileAbandonResult>{
  if(p.kind!=='failed-abandon'||p.issuedSchema!==mode.schemaVersion||!p.draftId||!exact(response,['operation']))invalid();
  const r=response.operation;
  if(!exact(r,['version','outcome','ownerUserId','entityKind','folder','attachmentRevision','operationId','requestSha256','id','updatedAt','bodyRevision','expiresAt','action','attachmentId'])||
    r.version!==1||r.outcome!=='committed'||r.ownerUserId!==p.ownerUserId||r.entityKind!=='draft'||r.folder!=='drafts'||r.operationId!==p.operationId||r.requestSha256!==p.requestSha256||
    r.id!==p.draftId||r.attachmentRevision!==p.attachmentRevision+1||!iso(r.updatedAt)||Date.parse(r.updatedAt)<=Date.parse(p.previousUpdatedAt!)||
    !(r.bodyRevision===null||draftId(r.bodyRevision))||r.action!=='remove'||!draftId(r.attachmentId)||r.expiresAt!==Number(p.operationId.slice(0,10))+86400)invalid();
  const s=await readWebFailedRecoveryTarget(mode,targetFor(p.draftId,{addressId:p.addressId,domainId:p.domainId}),api);
  if(s.updatedAt!==r.updatedAt||s.bodyRevision!==r.bodyRevision||s.attachmentRevision!==r.attachmentRevision||s.status==='uploading'||
    s.failed.some(f=>f.id===r.attachmentId)||await failedRecoveryCommitment(s.schemaVersion,s.bodyRevision,s.readyCount,s.failed,r.attachmentId)!==p.expectedDraftSha256||!current()){
    recoverySelections.delete(s);invalid();
  }
  settled.add(p);return {kind:'recovered',proof:p,selection:s};
}
export async function commitWebFailedFileAbandon(mode:WebSendMode,plan:WebFailedFileAbandonPlan,store:Pick<ReturnType<typeof webTypedDraftStore>,'remember'>,api:API=requestWebTypedDraft,current:()=>boolean=()=>true,admit:Admission=browserAdmission):Promise<WebFailedFileAbandonResult>{
  const entry=abandonPlans.get(plan);if(!entry)invalid();abandonPlans.delete(plan);
  mode=requireWebModernDraftMode(mode);
  if(owner(mode)!==plan.ownerUserId||mode.schemaVersion!==plan.schemaVersion)invalid();
  const s=entry.selection,p=freeze({version:1 as const,kind:'failed-abandon' as const,ownerUserId:plan.ownerUserId,issuedSchema:plan.schemaVersion,draftId:plan.draftId,
    addressId:s.target.addressId,domainId:s.target.domainId,operationId:plan.operationId,requestSha256:await hash(entry.bytes),
    expectedDraftSha256:await failedRecoveryCommitment(s.schemaVersion,s.bodyRevision,s.readyCount,entry.remaining,entry.attachmentId),
    attachmentRevision:s.attachmentRevision,previousUpdatedAt:s.updatedAt});
  return admit('flaremail:typed-draft-write:'+encodeURIComponent(p.ownerUserId),async()=>{
    if(!current()||!store.remember(p))invalid();
    const checked:API=async(path,init)=>{if(!current())invalid();const value=await api(path,init);if(!current())invalid();return value;};
    try{return await readFailedAbandonResult(mode,p,await checked(root+'/attachments/recovery/abandon',{method:'POST',headers:{'content-type':'application/json'},body:entry.bytes}),checked,current);}
    catch{return {kind:'lookup-only',proof:p};}
  });
}
export async function lookupWebFailedFileAbandon(mode:WebSendMode,p:WebTypedDraftProof,api:API=requestWebTypedDraft,current:()=>boolean=()=>true):Promise<WebFailedFileAbandonResult>{
  mode=requireWebModernDraftMode(mode);
  if(!isProof(p)||p.kind!=='failed-abandon'||owner(mode)!==p.ownerUserId||!current())invalid();
  if(mode.schemaVersion!==p.issuedSchema)return {kind:'lookup-only',proof:p};
  const checked:API=async(path,init)=>{if(!current())invalid();const value=await api(path,init);if(!current())invalid();return value;};
  try{
    const result=await checked(root+'/attachments?entityKind=draft&folder=drafts&id='+p.draftId,{method:'GET',headers:{'x-composition-operation-id':p.operationId,'x-composition-request-sha256':p.requestSha256}});
    return await readFailedAbandonResult(mode,p,result,checked,current);
  }catch{return {kind:'lookup-only',proof:p};}
}
