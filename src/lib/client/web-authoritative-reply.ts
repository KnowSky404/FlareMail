import { ClientApiError } from './api';
import { isValidMailboxEmail, parseAddressList, type MailAddress, type ComposeInput, type MailMessage, type WorkspaceSnapshot } from '$lib/domain/mail';
import { requestWebReply, validateWebSendMode, type WebSendMode } from './web-real-send';
import { readWebTypedDraft } from './web-typed-draft';

type Requester=typeof requestWebReply;
type Address=WorkspaceSnapshot['mailIdentityOptions']['addresses'][number];
const prefix='/api/workspace/composition/v1',lineageRoot='/api/workspace/composition/v2';
function invalid():never{throw new ClientApiError(409,'WEB_REPLY_REVIEW_REQUIRED','Unable to verify the original reply.');}
const dict=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const exact=(v:unknown,keys:string[]):v is Record<string,unknown>=>dict(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const whole=(re:RegExp,v:unknown):v is string=>typeof v==='string'&&re.exec(v)?.[0]===v;
const id=(v:unknown):v is string=>whole(/^[A-Za-z0-9:._-]{1,128}$/u,v);
const uuid=(v:unknown):v is string=>whole(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,v);
const sha=(v:unknown):v is string=>whole(/^[0-9a-f]{64}$/u,v);
const op=(v:unknown):v is string=>whole(/^\d{10}\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,v);
const iso=(v:unknown):v is string=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v;
const encoder=new TextEncoder(),length=(s:string)=>encoder.encode(s).length;
const hash=async(s:string)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(s))),b=>b.toString(16).padStart(2,'0')).join('');
const frames=(f:(string|null)[])=>hash(f.map(v=>v===null?'-:':length(v)+':'+v).join(''));
const clean=(s:unknown,n:number):s is string=>typeof s==='string'&&length(s)<=n&&!/[\0\p{Cs}]/u.test(s);
function same(a:unknown,b:unknown):boolean{
  if(a===b)return true;
  if(Array.isArray(a)||Array.isArray(b))return Array.isArray(a)&&Array.isArray(b)&&a.length===b.length&&a.every((v,i)=>same(v,b[i]));
  return dict(a)&&dict(b)&&Object.keys(a).length===Object.keys(b).length&&Object.keys(a).every(k=>Object.hasOwn(b,k)&&same(a[k],b[k]));
}
const post=(data:unknown):RequestInit=>({method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});
const mailbox=(v:unknown):v is MailAddress=>exact(v,['name','email'])&&clean(v.name,800)&&v.name.length<=200&&v.name.trim()===v.name&&!/[\p{Cc}\p{Cf}]/u.test(v.name)&&typeof v.email==='string'&&v.email===v.email.trim()&&isValidMailboxEmail(v.email)&&v.email===v.email.toLowerCase();
const list=(v:unknown):v is MailAddress[]=>Array.isArray(v)&&v.length<=100&&v.every(mailbox);
export type ReplyTarget=Readonly<{entityKind:'inbound';folder:'inbox';id:string;addressId:string;domainId:string}>;
type ReplySender=MailAddress&{addressId:string;domainId:string;canSend:true;canReceive:boolean};
const sender=(v:unknown,t:ReplyTarget):v is ReplySender=>exact(v,['name','email','addressId','domainId','canSend','canReceive'])&&mailbox({name:v.name,email:v.email})&&v.addressId===t.addressId&&v.domainId===t.domainId&&v.canSend===true&&typeof v.canReceive==='boolean';
const rfc=(v:unknown):v is string=>whole(/^<[a-z0-9_+%!-]+(?:\.[a-z0-9_+%!-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)*>$/u,v);
const thread=(parent:unknown,refs:unknown)=>rfc(parent)&&typeof refs==='string'&&length(parent+refs)<=8192&&refs.split(' ').every(rfc)&&new Set(refs.split(' ')).size===refs.split(' ').length&&refs.split(' ').at(-1)===parent;
const freeze=<T>(v:T):T=>{if(v&&typeof v==='object'){Object.freeze(v);for(const x of Object.values(v))freeze(x);}return v;};
export type WebReplyChoice=Readonly<{ownerUserId:string;schemaVersion:number;target:ReplyTarget;revision:string;subject:string;from:ReplySender;historical:boolean}>;
const choices=new WeakSet<WebReplyChoice>();
/** Only use exact Inbox managed-address coordinates from the visible row and
 * directory. Never derive from From/Reply-To or the delivery envelope. */
export async function selectWebReply(mode:WebSendMode,message:MailMessage,addresses:readonly Address[],api:Requester=requestWebReply):Promise<WebReplyChoice>{
  mode=validateWebSendMode(mode);
  const a=addresses.find(v=>v.id===message.recipientAddressId);
  if(mode.mode!=='real-v2'||!id(mode.ownerUserId)||message.source!=='inbound'||message.folder!=='inbox'||message.archivedAt||message.quarantinedAt||!message.id.startsWith('email:')||!id(message.id)||!a||!id(a.id)||!id(a.domainId))invalid();
  const target:ReplyTarget={entityKind:'inbound',folder:'inbox',id:message.id,addressId:a.id,domainId:a.domainId};
  const selected=await api(prefix+'/selection',post({ownerUserId:mode.ownerUserId,target}));
  if(!exact(selected,['version','ownerUserId','target','revision','subject','archivedAt','from','attachments'])||selected.version!==1||selected.ownerUserId!==mode.ownerUserId||!same(selected.target,target)||!sha(selected.revision)||!clean(selected.subject,998)||selected.archivedAt!==null||!sender(selected.from,target)||selected.from.email!==a.email||!Array.isArray(selected.attachments)||selected.attachments.length>10)invalid();
  const base={ownerUserId:mode.ownerUserId,target,revision:selected.revision};
  let historical=false;
  try{
    const response=await api(prefix+'/reply/availability',post(base));
    if(!exact(response,['version','ownerUserId','target','revision','mode','available'])||response.version!==1||response.ownerUserId!==base.ownerUserId||!same(response.target,target)||response.revision!==base.revision||response.mode!=='reply'||response.available!==true)invalid();
  }catch(error){
    // Only actual conflict may ask the distinct historical eligibility
    // endpoint. It independently proves an absent marker and same revision.
    if(!(error instanceof ClientApiError)||error.status!==409||error.code!=='COMPOSITION_CONFLICT')throw error;
    const response=await api(prefix+'/reply/historical/availability',post(base));
    if(!exact(response,['version','ownerUserId','target','revision','mode','verificationRequired'])||response.version!==1||response.ownerUserId!==base.ownerUserId||!same(response.target,target)||response.revision!==base.revision||response.mode!=='reply'||response.verificationRequired!==true)invalid();
    historical=true;
  }
  const choice=freeze({...base,schemaVersion:mode.schemaVersion,subject:selected.subject,from:structuredClone(selected.from),historical});choices.add(choice);return choice;
}
type Candidate={from:ReplySender;to:MailAddress[];cc:MailAddress[];subject:string;body:string;inReplyTo:string|null;references:string|null;attachments:[]};
export type WebReplyPreview=Readonly<{choice:WebReplyChoice;includeText:boolean;draft:Candidate}>;
const live=new WeakMap<WebReplyPreview,{command:Record<string,unknown>;candidateSha:string}>();
const addresses=(v:MailAddress[])=>[String(v.length),...v.flatMap(a=>[a.name,a.email])];
export function webReplyCandidateDigest(choice:WebReplyChoice,includeText:boolean,d:Candidate,historicalProof?:string){
  const t=choice.target,from=d.from;
  return frames([historicalProof?'flaremail-candidate-historical-v1':'flaremail-candidate-v1',choice.ownerUserId,t.entityKind,t.id,t.folder,t.addressId,t.domainId,choice.revision,'reply',includeText?'1':'0',from.addressId,from.domainId,from.name,from.email,from.canSend?'1':'0',from.canReceive?'1':'0',...addresses(d.to),...addresses(d.cc),d.subject,d.body,d.inReplyTo,d.references,'0',...(historicalProof?[historicalProof]:[])]);
}
export async function previewWebReply(choice:WebReplyChoice,includeText:boolean,api:Requester=requestWebReply):Promise<WebReplyPreview>{
  if(!choices.has(choice)||typeof includeText!=='boolean')invalid();
  const command={ownerUserId:choice.ownerUserId,target:choice.target,revision:choice.revision,mode:'reply',includeText,attachments:[]};
  const result=await api(prefix+(choice.historical?'/reply/historical/preview':'/preview'),post(command));
  if(!exact(result,['version','ownerUserId','target','revision','mode','includeText','localOnly','draft',...(choice.historical?['historicalProof']:[])])||result.version!==1||result.ownerUserId!==choice.ownerUserId||!same(result.target,choice.target)||result.revision!==choice.revision||result.mode!=='reply'||result.includeText!==includeText||result.localOnly!==true||(choice.historical&&!sha(result.historicalProof)))invalid();
  const d=result.draft;
  if(!exact(d,['from','to','cc','subject','body','inReplyTo','references','attachments'])||!sender(d.from,choice.target)||!same(d.from,choice.from)||!list(d.to)||d.to.length!==1||d.to[0].email===d.from.email||!Array.isArray(d.cc)||d.cc.length||!clean(d.subject,998)||!clean(d.body,1024*1024)||(!includeText&&d.body!==''||includeText&&!d.body.startsWith('\n\n> '))||!thread(d.inReplyTo,d.references)||!Array.isArray(d.attachments)||d.attachments.length)invalid();
  const candidate=freeze(structuredClone(d)) as Candidate;
  const preview=freeze({choice,includeText,draft:candidate});
  const historicalProof=choice.historical?result.historicalProof as string:undefined;
  live.set(preview,{command:{...command,...(historicalProof?{historicalProof}:{})},candidateSha:await webReplyCandidateDigest(choice,includeText,candidate,historicalProof)});
  return preview;
}
export function cancelWebReply(preview:WebReplyPreview){live.delete(preview);}
type ReplyProofFields={ownerUserId:string;sourceId:string;addressId:string;domainId:string;operationId:string;requestSha256:string;expectedDraftSha256:string};
export type ReplyCreateProof=Readonly<ReplyProofFields&({version:1}|{version:2;issuedSchema:56})>;
const replyProofKeys=['version','ownerUserId','sourceId','addressId','domainId','operationId','requestSha256','expectedDraftSha256'];
const proof=(v:unknown):v is ReplyCreateProof=>dict(v)&&
  (v.version===1?exact(v,replyProofKeys):v.version===2&&v.issuedSchema===56&&exact(v,[...replyProofKeys,'issuedSchema']))&&
  id(v.ownerUserId)&&id(v.sourceId)&&v.sourceId.startsWith('email:')&&id(v.addressId)&&id(v.domainId)&&op(v.operationId)&&sha(v.requestSha256)&&sha(v.expectedDraftSha256);
const draftDigest=(d:{from:MailAddress;to:MailAddress[];cc:MailAddress[];subject:string;body:string;inReplyTo:string|null;references:string|null})=>frames(['flaremail-web-reply-create-v1',d.from.name,d.from.email,...addresses(d.to),...addresses(d.cc),d.subject,d.body,d.inReplyTo,d.references]);
type StorageLike=Pick<Storage,'length'|'key'|'getItem'|'setItem'|'removeItem'>;
const verifiedProofs=new WeakSet<ReplyCreateProof>();
// Persistent proof is lookup-only, never sufficient to mint source authority.
const liveCreationProofs=new WeakSet<ReplyCreateProof>();
export function webReplyCreateStore(storage:StorageLike){
  const ownerPrefix=(owner:string)=>'flaremail:reply-create:v1:'+encodeURIComponent(owner)+':';
  const key=(p:ReplyCreateProof)=>ownerPrefix(p.ownerUserId)+encodeURIComponent(p.sourceId)+':'+p.operationId;
  const read=(owner:string)=>{
    if(!id(owner)||storage.length>10000)invalid();const out:ReplyCreateProof[]=[];
    for(let i=0;i<storage.length;i++){
      const k=storage.key(i);if(!k?.startsWith(ownerPrefix(owner)))continue;
      const raw=storage.getItem(k);if(!raw||raw.length>2048)invalid();let p:unknown;try{p=JSON.parse(raw);}catch{invalid();}
      if(!proof(p)||p.ownerUserId!==owner||key(p)!==k)invalid();out.push(Object.freeze(p));if(out.length>32)invalid();
    }
    return out;
  };
  return {list:read,remember(p:ReplyCreateProof){if(!proof(p))return false;const existing=read(p.ownerUserId);if(existing.length>=32||existing.some(v=>v.sourceId===p.sourceId)||storage.getItem(key(p))!==null)return false;const raw=JSON.stringify(p);storage.setItem(key(p),raw);return storage.getItem(key(p))===raw;},dismiss(p:ReplyCreateProof){if(!verifiedProofs.has(p))invalid();if(storage.getItem(key(p))===JSON.stringify(p))storage.removeItem(key(p));}};
}
export type WebVerifiedReply=Readonly<{ownerUserId:string;draftId:string;addressId:string;domainId:string;from:MailAddress;to:MailAddress;inReplyTo:string|null;references:string|null;initialBody:string;initialUpdatedAt:string;initialBodyRevision:string|null}>;
const authority=new WeakSet<WebVerifiedReply>();
export function verifiedReplyMatches(v:WebVerifiedReply|undefined,mode:WebSendMode,input:ComposeInput){
  if(!v||!authority.has(v)||v.ownerUserId!==mode.ownerUserId||v.draftId!==input.draftId||v.addressId!==input.senderAddressId||v.inReplyTo!==(input.inReplyTo??null)||v.references!==(input.references??null))return false;
  return same(parseAddressList(input.to??input.toEmail??''),[v.to])&&!parseAddressList(input.cc??[]).length&&!parseAddressList(input.bcc??[]).length&&!parseAddressList(input.replyTo??[]).length;
}
export type ReplyCreateResult={kind:'created';proof:ReplyCreateProof;input:ComposeInput;authority:WebVerifiedReply}|{kind:'recovered';proof:ReplyCreateProof;input:ComposeInput}|{kind:'lookup-only';proof:ReplyCreateProof}|{kind:'committed-inactive';proof:ReplyCreateProof;id:string};
async function readCreated(p:ReplyCreateProof,response:unknown,api:Requester,current:()=>boolean):Promise<ReplyCreateResult>{
  if(!exact(response,['operation']))invalid();const r=response.operation;
  if(!exact(r,['version','action','outcome','ownerUserId','entityKind','folder','attachmentRevision','operationId','requestSha256','id','updatedAt','bodyRevision','expiresAt'])||r.version!==1||r.action!=='create'||r.outcome!=='committed'||r.ownerUserId!==p.ownerUserId||r.entityKind!=='draft'||r.folder!=='drafts'||r.attachmentRevision!==0||r.operationId!==p.operationId||r.requestSha256!==p.requestSha256||!uuid(r.id)||!iso(r.updatedAt)||(r.bodyRevision!==null&&!id(r.bodyRevision))||r.expiresAt!==Number(p.operationId.slice(0,10))+86400)invalid();
  const target={entityKind:'draft',folder:'drafts',id:r.id,addressId:p.addressId,domainId:p.domainId};
  const s=await api(prefix+'/selection',post({ownerUserId:p.ownerUserId,target}));
  if(!exact(s,['version','ownerUserId','target','revision','subject','archivedAt','from','options','to','cc','replyTo','hasBcc','body','updatedAt','bodyRevision','attachmentRevision','attachments'])||s.version!==1||s.ownerUserId!==p.ownerUserId||!same(s.target,target)||!sha(s.revision)||s.archivedAt!==null||!clean(s.subject,998)||!clean(s.body,1024*1024)||!sender(s.from,{entityKind:'inbound',folder:'inbox',id:p.sourceId,addressId:p.addressId,domainId:p.domainId})||!list(s.to)||s.to.length!==1||!Array.isArray(s.cc)||s.cc.length||!Array.isArray(s.replyTo)||s.replyTo.length||s.hasBcc!==false||s.updatedAt!==r.updatedAt||s.bodyRevision!==r.bodyRevision||s.attachmentRevision!==0||!Array.isArray(s.attachments)||s.attachments.length)invalid();
  // Typed selection intentionally omits thread metadata. Check the exact same
  // active draft receipt and its RFC fields via the existing scoped detail.
  const detail=await api('/api/workspace/drafts/'+r.id+'?active=1',{method:'GET'});
  if(!exact(detail,['message','html','bodyRevision','attachments','attachmentRevision','receipt'])||detail.html!==''||detail.bodyRevision!==r.bodyRevision||detail.attachmentRevision!==0||!Array.isArray(detail.attachments)||detail.attachments.length||!same(detail.receipt,{version:1,ownerUserId:p.ownerUserId,entityKind:'draft',folder:'drafts',id:r.id,status:'active',updatedAt:r.updatedAt,bodyRevision:r.bodyRevision,attachmentRevision:0})||!dict(detail.message))invalid();
  const m=detail.message, inReplyTo=m.inReplyTo??null, references=m.references??null;
  if(m.id!==r.id||m.folder!=='drafts'||m.source!=='workspace'||m.senderAddressId!==p.addressId||m.sentAt!==r.updatedAt||m.fromName!==s.from.name||m.fromEmail!==s.from.email||m.subject!==s.subject||m.messageId!=null||!thread(inReplyTo,references))invalid();
  const verified={from:{name:s.from.name,email:s.from.email},to:s.to,cc:s.cc as MailAddress[],subject:s.subject,body:s.body,inReplyTo:inReplyTo as string|null,references:references as string|null};
  if(await draftDigest(verified)!==p.expectedDraftSha256)invalid();
  // New 56 receipts must also positively classify as the exact reply origin.
  // A legacy V1 proof does not establish which schema produced its draft.
  if(p.version===2){
    const classified=await api(lineageRoot+'/draft-lineage',post({ownerUserId:p.ownerUserId,target,revision:s.revision}));
    if(!exact(classified,['version','action','ownerUserId','target','revision','kind'])||classified.version!==1||classified.action!=='draft-lineage'||classified.ownerUserId!==p.ownerUserId||!same(classified.target,target)||classified.revision!==s.revision||classified.kind!=='reply')invalid();
  }
  if(!current())invalid();
  const reply=freeze({ownerUserId:p.ownerUserId,draftId:r.id,addressId:p.addressId,domainId:p.domainId,from:verified.from,to:verified.to[0],inReplyTo:verified.inReplyTo,references:verified.references,initialBody:verified.body,initialUpdatedAt:r.updatedAt,initialBodyRevision:r.bodyRevision as string|null});verifiedProofs.add(p);
  const input:ComposeInput={draftId:r.id,expectedUpdatedAt:r.updatedAt,bodyRevision:r.bodyRevision??undefined,attachmentRevision:0,senderAddressId:p.addressId,to:structuredClone(verified.to),cc:[],bcc:[],replyTo:[],subject:verified.subject,body:verified.body,html:'',attachments:[],inReplyTo:verified.inReplyTo,references:verified.references};
  if(!liveCreationProofs.has(p))return {kind:'recovered',proof:p,input};
  liveCreationProofs.delete(p);authority.add(reply);return {kind:'created',proof:p,input,authority:reply};
}
export async function confirmWebReplyCreate(mode:WebSendMode,preview:WebReplyPreview,store:Pick<ReturnType<typeof webReplyCreateStore>,'remember'>,api:Requester=requestWebReply,stillCurrent:()=>boolean=()=>true):Promise<ReplyCreateResult>{
  const grant=live.get(preview);if(!grant)invalid();live.delete(preview);
  mode=validateWebSendMode(mode);const c=preview.choice;
  if(mode.mode!=='real-v2'||mode.ownerUserId!==c.ownerUserId||mode.schemaVersion!==c.schemaVersion)invalid();
  const operationId=Math.floor(Date.now()/1000)+'.'+crypto.randomUUID(),command={...grant.command,operationId,candidateDigest:grant.candidateSha};
  const bytes=JSON.stringify(command);
  const fields={ownerUserId:c.ownerUserId,sourceId:c.target.id,addressId:c.target.addressId,domainId:c.target.domainId,operationId,requestSha256:await hash(bytes),expectedDraftSha256:await draftDigest(preview.draft)};
  const p:ReplyCreateProof=freeze(mode.schemaVersion===56?{version:2 as const,issuedSchema:56 as const,...fields}:{version:1 as const,...fields});
  if(!stillCurrent()||!store.remember(p))invalid();
  liveCreationProofs.add(p);
  const checked:Requester=async(path,init)=>{if(!stillCurrent())invalid();const r=await api(path,init);if(!stillCurrent())invalid();return r;};
  try{return await readCreated(p,await checked(prefix+'/create/from-source',{method:'POST',headers:{'content-type':'application/json'},body:bytes}),checked,stillCurrent);}
  catch{return {kind:'lookup-only',proof:p};}
}
async function readDurableReply(mode:WebSendMode,p:ReplyCreateProof,response:unknown,directory:readonly Address[],api:Requester,current:()=>boolean):Promise<ReplyCreateResult>{
  if(p.version!==2||mode.schemaVersion!==56||
    !exact(response,['version','action','outcome','ownerUserId','id','operationId','requestSha256','kind','draftAvailability'])||response.version!==1||response.action!=='draft-lineage-create'||response.outcome!=='committed'||
    response.ownerUserId!==p.ownerUserId||!uuid(response.id)||response.operationId!==p.operationId||response.requestSha256!==p.requestSha256||response.kind!=='reply'||
    (response.draftAvailability!=='active'&&response.draftAvailability!=='not-active'))invalid();
  if(response.draftAvailability==='not-active'){
    if(!current())invalid();
    verifiedProofs.add(p);liveCreationProofs.delete(p);return {kind:'committed-inactive',proof:p,id:response.id};
  }
  const d=await readWebTypedDraft(mode,response.id,directory,api),c=d.content;
  if(d.lineage!=='reply'||d.target.id!==response.id||d.target.addressId!==p.addressId||d.target.domainId!==p.domainId||d.attachmentRevision!==0||
    c.to.length!==1||c.to[0].email===c.from.email||c.cc.length||c.bcc.length||c.replyTo.length||c.attachments.length||
    !thread(c.inReplyTo,c.references)||await draftDigest(c)!==p.expectedDraftSha256||!current())invalid();
  const input:ComposeInput=structuredClone({draftId:d.target.id,expectedUpdatedAt:d.updatedAt,bodyRevision:d.bodyRevision??undefined,attachmentRevision:0,senderAddressId:d.target.addressId,
    to:c.to,cc:[],bcc:[],replyTo:[],subject:c.subject,body:c.body,html:'',attachments:[],inReplyTo:c.inReplyTo,references:c.references});
  // A durable lookup can recover a verified existing draft, but must never
  // mint the live preview's ephemeral grant (even in the creating tab).
  verifiedProofs.add(p);liveCreationProofs.delete(p);return {kind:'recovered',proof:p,input};
}
export async function lookupWebReplyCreate(mode:WebSendMode,p:ReplyCreateProof,directory:readonly Address[],api:Requester=requestWebReply,current:()=>boolean=()=>true):Promise<ReplyCreateResult>{
  mode=validateWebSendMode(mode);directory=structuredClone(directory);
  if(!proof(p)||mode.ownerUserId!==p.ownerUserId||!current())invalid();
  if(p.version===2&&(mode.mode!=='real-v2'||mode.schemaVersion!==56))return {kind:'lookup-only',proof:p};
  const durable=p.version===2;
  const checked:Requester=async(path,init)=>{if(!current())invalid();const r=await api(path,init);if(!current())invalid();return r;};
  try{
    const result=await checked(durable?lineageRoot+'/create/operation':prefix+'/create',{method:'GET',headers:{'x-composition-operation-id':p.operationId,'x-composition-request-sha256':p.requestSha256}});
    return durable?await readDurableReply(mode,p,result,directory,checked,current):await readCreated(p,result,checked,current);
  }catch{return {kind:'lookup-only',proof:p};}
}
