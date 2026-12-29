import { describe,expect,test } from 'bun:test';
import { createHash } from 'node:crypto';
import { ClientApiError } from './api';
import { selectWebReply,previewWebReply,confirmWebReplyCreate,lookupWebReplyCreate,cancelWebReply,webReplyCreateStore,verifiedReplyMatches,webReplyCandidateDigest,type WebReplyChoice,type ReplyCreateProof } from './web-authoritative-reply';
import type { MailMessage, WorkspaceSnapshot } from '$lib/domain/mail';
const mode={version:1,ownerUserId:'u',schemaVersion:55,mode:'real-v2'} as const;
const mode56={...mode,schemaVersion:56} as const;
const id='12345678-1234-4abc-8abc-123456789abc',revision='0'.repeat(64),stamp='2026-12-29T11:00:00.000Z';
const target={entityKind:'inbound',folder:'inbox',id:'email:m',addressId:'a',domainId:'d'} as const;
const from={name:'阿/达',email:'a@example.test',addressId:'a',domainId:'d',canSend:true as const,canReceive:true};
const recipient={name:'🙂',email:'t@example.test'};
const address={id:'a',domainId:'d',email:from.email,displayName:from.name,lifecycleStatus:'active',sendEnabled:true,isDefaultSender:true,domainEnabled:true,resendStatus:'verified',resendSendingStatus:'enabled',resendCheckedAt:stamp,resendCheckFailed:false,sendReady:true} as const satisfies WorkspaceSnapshot['mailIdentityOptions']['addresses'][number];
const message={id:'email:m',source:'inbound',folder:'inbox',recipientAddressId:'a',fromEmail:'wrong@example.test',envelopeRecipient:'wrong2@example.test',subject:'e\u0301'} as MailMessage;
const parent='<source@external.test>',candidate={from,to:[recipient],cc:[],subject:'Re: e\u0301',body:'\n\n> A/B\r\n> 中文',inReplyTo:parent,references:parent,attachments:[] as []};
const sum=(s:string)=>createHash('sha256').update(s).digest('hex');
class MemoryStorage{
  data=new Map<string,string>();get length(){return this.data.size;}key(i:number){return [...this.data.keys()][i]??null;}
  getItem(k:string){return this.data.get(k)??null;}setItem(k:string,v:string){this.data.set(k,v);}removeItem(k:string){this.data.delete(k);}
}
function fixture(){
  const calls:{path:string;method?:string}[]=[],storage=new MemoryStorage(),store=webReplyCreateStore(storage);
  let historical=false,lost=false,patch:(v:Record<string,unknown>)=>unknown=v=>v,selectionPatch:(v:Record<string,unknown>)=>unknown=v=>v;
  let created:Record<string,unknown>|null=null,expected={...candidate},lineage='reply',availability='active';
  let change:(path:string,v:Record<string,unknown>)=>unknown=(_path,v)=>v;
  const base={version:1,ownerUserId:'u',target,revision,subject:message.subject,archivedAt:null,from,attachments:[]};
  const api=async(path:string,init?:RequestInit)=>{
    calls.push({path,method:init?.method});const body=init?.body?JSON.parse(String(init.body)):null;
    if(path.endsWith('/selection')){
      if(body.target.entityKind==='inbound')return selectionPatch(base);
      return change(path,{...base,target:body.target,subject:expected.subject,body:expected.body,updatedAt:stamp,bodyRevision:null,attachmentRevision:0,options:[from],to:expected.to,cc:[],replyTo:[],hasBcc:false});
    }
    if(path.endsWith('/draft-lineage'))return change(path,{version:1,action:'draft-lineage',ownerUserId:'u',target:body.target,revision:body.revision,kind:lineage});
    if(path.endsWith('/create/operation')){
      const h=new Headers(init?.headers);expect(h.get('x-composition-operation-id')).toBe(String(created?.operationId));expect(h.get('x-composition-request-sha256')).toBe(String(created?.requestSha256));
      return change(path,{version:1,action:'draft-lineage-create',outcome:'committed',ownerUserId:'u',id,operationId:created?.operationId,requestSha256:created?.requestSha256,kind:lineage,draftAvailability:availability});
    }
    const avail={version:1,ownerUserId:'u',target,revision,mode:'reply'};
    if(path.endsWith('/reply/availability')){if(historical)throw new ClientApiError(409,'COMPOSITION_CONFLICT','conflict');return {...avail,available:true};}
    if(path.endsWith('/historical/availability'))return {...avail,verificationRequired:true};
    if(path.endsWith('/preview')){
      expected={...candidate,body:body.includeText?candidate.body:''};
      return patch({...avail,includeText:body.includeText,localOnly:true,draft:expected,...(historical?{historicalProof:'a'.repeat(64)}:{})});
    }
    if(path.endsWith('/create/from-source')){
      const p=store.list('u').find(p=>p.operationId===body.operationId)!;
      expect(p.requestSha256).toBe(sum(String(init?.body)));expect(body.mode).toBe('reply');expect(body.attachments).toEqual([]);
      expect(body.candidateDigest).toMatch(/^[a-f0-9]{64}$/);
      created={version:1,action:'create',outcome:'committed',ownerUserId:'u',entityKind:'draft',folder:'drafts',attachmentRevision:0,operationId:body.operationId,requestSha256:p.requestSha256,id,updatedAt:stamp,bodyRevision:null,expiresAt:Number(body.operationId.slice(0,10))+86400};
      if(lost)throw Error('lost');return {operation:created};
    }
    if(path.endsWith('/create')&&init?.method==='GET'){
      const h=new Headers(init.headers);expect(h.get('x-composition-operation-id')).toBe(String(created?.operationId));expect(h.get('x-composition-request-sha256')).toBe(String(created?.requestSha256));return {operation:created};
    }
    if(path.endsWith(id+'?active=1'))return change(path,{message:{id,folder:'drafts',source:'workspace',senderAddressId:'a',sentAt:stamp,fromName:from.name,fromEmail:from.email,subject:expected.subject,body:expected.body.trim(),inReplyTo:expected.inReplyTo,references:expected.references,html:'',toAddresses:expected.to,ccAddresses:[],bccAddresses:[],replyToAddresses:[],toEmail:expected.to[0].email,toName:expected.to[0].name,preview:'Preview',labels:[],read:true,starred:false,deliveryStatus:'draft',hasAttachments:false},html:'',bodyRevision:null,attachments:[],attachmentRevision:0,receipt:{version:1,ownerUserId:'u',entityKind:'draft',folder:'drafts',id,status:'active',updatedAt:stamp,bodyRevision:null,attachmentRevision:0}});
    throw Error('unexpected endpoint');
  };
  return {calls,storage,store,api,choice:(m=mode as typeof mode|typeof mode56)=>selectWebReply(m,message,[address],api),historical:()=>{historical=true;},lost:()=>{lost=true;},patch:(f:typeof patch)=>{patch=f;},selectionPatch:(f:typeof selectionPatch)=>{selectionPatch=f;},lineage:(v:string)=>{lineage=v;},availability:(v:string)=>{availability=v;},change:(f:typeof change)=>{change=f;},mutateBody:(v:string)=>{expected={...expected,body:v};}};
}

describe('authoritative Web single reply',()=>{
  test('independent literal UTF-8 candidate digest matches backend golden vector',async()=>{
    const choice={ownerUserId:'u',target,revision,schemaVersion:mode.schemaVersion,subject:message.subject,from,historical:false} as WebReplyChoice;
    expect(await webReplyCandidateDigest(choice,true,{...candidate,inReplyTo:null,references:null})).toBe('80240150208c89b3e7b26868cbedee7409c99c54fb3adbe00495a13bdac72f95');
    expect(await webReplyCandidateDigest({...choice,historical:true},true,{...candidate,inReplyTo:null,references:null},'ab'.repeat(32))).toBe('e2e6b2aeba0f39743492639d4d3a0b95659e54df44b049a8001c622fcbe47268');
  });
  test('selection + explicit quote preview is read-only and ignores visible wrong From/envelope',async()=>{
    const f=fixture(),choice=await f.choice();expect(choice.target).toEqual(target);
    const p=await previewWebReply(choice,true,f.api);expect(p.draft.to).toEqual([recipient]);expect(p.draft.body).toContain('中文');
    expect(f.calls.map(c=>c.path)).toEqual(['/api/workspace/composition/v1/selection','/api/workspace/composition/v1/reply/availability','/api/workspace/composition/v1/preview']);
    cancelWebReply(p);await expect(confirmWebReplyCreate(mode,p,f.store,f.api)).rejects.toMatchObject({code:'WEB_REPLY_REVIEW_REQUIRED'});
    expect(f.store.list('u')).toEqual([]);
  });
  test('historical mode uses independently scoped eligibility and explicit historical preview only',async()=>{
    const f=fixture();f.historical();const choice=await f.choice();expect(choice.historical).toBe(true);
    expect(f.calls.map(c=>c.path.split('/').at(-1))).toEqual(['selection','availability','availability']);
    const p=await previewWebReply(choice,false,f.api);expect(p.draft.body).toBe('');expect(f.calls.at(-1)?.path).toContain('/historical/preview');
  });
  test('stale/malformed selection, missing managed address or malformed preview fails before any create',async()=>{
    const f=fixture();f.selectionPatch(v=>({...v,ownerUserId:'foreign'}));await expect(f.choice()).rejects.toMatchObject({code:'WEB_REPLY_REVIEW_REQUIRED'});
    expect(f.calls).toHaveLength(1);
    const g=fixture();await expect(selectWebReply(mode,{...message,recipientAddressId:undefined},[address],g.api)).rejects.toMatchObject({code:'WEB_REPLY_REVIEW_REQUIRED'});expect(g.calls).toEqual([]);
    const h=fixture();const choice=await h.choice();h.patch(v=>({...v,draft:{...candidate,cc:[recipient]}}));await expect(previewWebReply(choice,true,h.api)).rejects.toMatchObject({code:'WEB_REPLY_REVIEW_REQUIRED'});
    expect(h.calls.every(c=>!c.path.includes('/create'))).toBe(true);
  });
  test('null RFC parent is not a source-authenticated Web reply: reject before any create or proof',async()=>{
    const f=fixture();const choice=await f.choice();
    f.patch(v=>({...v,draft:{...candidate,inReplyTo:null,references:null}}));
    await expect(previewWebReply(choice,true,f.api)).rejects.toMatchObject({code:'WEB_REPLY_REVIEW_REQUIRED'});
    expect(f.calls.every(c=>!c.path.includes('/create'))).toBe(true);
    expect(f.store.list('u')).toEqual([]);
  });
  test('once create persists minimal proof before POST, exact receipt/readback mints only current authority',async()=>{
    const f=fixture(),p=await previewWebReply(await f.choice(),false,f.api),result=await confirmWebReplyCreate(mode,p,f.store,f.api);
    expect(result.kind).toBe('created');if(result.kind!=='created')throw Error();
    expect(verifiedReplyMatches(result.authority,mode,result.input)).toBe(true);
    expect(verifiedReplyMatches(result.authority,mode,{...result.input,to:[{name:'',email:'other@example.test'}]})).toBe(false);
    expect(verifiedReplyMatches({...result.authority},mode,result.input)).toBe(false);
    expect(result.input.body).toBe('');expect(f.store.list('u')).toHaveLength(1);expect(JSON.stringify(result.proof)).not.toContain('example.test');
    await expect(confirmWebReplyCreate(mode,p,f.store,f.api)).rejects.toMatchObject({code:'WEB_REPLY_REVIEW_REQUIRED'});
    expect(f.calls.filter(c=>c.path.endsWith('/create/from-source'))).toHaveLength(1);
    f.store.dismiss(result.proof);expect(f.store.list('u')).toEqual([]);
  });
  test('lost response permits only exact GET, persistent proof alone cannot mint source authority',async()=>{
    const f=fixture();f.lost();const p=await previewWebReply(await f.choice(),true,f.api);
    const result=await confirmWebReplyCreate(mode,p,f.store,f.api);expect(result.kind).toBe('lookup-only');
    expect(()=>f.store.dismiss(result.proof)).toThrow();
    const reloaded=f.store.list('u')[0];const recovered=await lookupWebReplyCreate(mode,reloaded,[address],f.api);expect(recovered.kind).toBe('recovered');
    const sameProcess=await lookupWebReplyCreate(mode,result.proof,[address],f.api);expect(sameProcess.kind).toBe('created');
    expect(f.calls.filter(c=>c.path.endsWith('/create/from-source'))).toHaveLength(1);
    expect(f.calls.filter(c=>c.path.endsWith('/create')&&c.method==='GET')).toHaveLength(2);
    if(sameProcess.kind==='created')expect(verifiedReplyMatches(sameProcess.authority,mode,sameProcess.input)).toBe(true);
    f.store.dismiss(reloaded);expect(f.store.list('u')).toEqual([]);
  });
});


describe('schema56 durable single Reply create recovery',()=>{
  async function preview(f:ReturnType<typeof fixture>){return previewWebReply(await f.choice(mode56),true,f.api);}
  test('new proof is issued for exact 56 choice and confirm, active direct response requires server reply lineage',async()=>{
    const f=fixture(),p=await preview(f),r=await confirmWebReplyCreate(mode56,p,f.store,f.api);
    expect(r.kind).toBe('created');expect(r.proof.version).toBe(2);
    if(r.proof.version===2)expect(r.proof.issuedSchema).toBe(56);
    expect(f.calls.filter(c=>c.path.endsWith('/draft-lineage'))).toHaveLength(1);expect(f.calls.filter(c=>c.path.endsWith('/create/from-source'))).toHaveLength(1);
    expect(JSON.stringify(r.proof)).not.toMatch(/external\.test|中文|A\/B/);f.store.dismiss(r.proof);
    for(const [selected,current] of [[mode56,mode],[mode,mode56]] as const){
      const g=fixture(),p=await previewWebReply(await g.choice(selected),false,g.api);
      await expect(confirmWebReplyCreate(current,p,g.store,g.api)).rejects.toThrow();expect(g.store.list('u')).toEqual([]);expect(g.calls.filter(c=>c.path.endsWith('/create/from-source'))).toHaveLength(0);
    }
    const h=fixture(),other=await preview(h);h.lineage('manual');
    const bad=await confirmWebReplyCreate(mode56,other,h.store,h.api);expect(bad.kind).toBe('lookup-only');expect(()=>h.store.dismiss(bad.proof)).toThrow();
  });
  test('lost 56 response uses exact durable GET, same-process recovery cannot regain live grant, reload verified current content and lineage',async()=>{
    const f=fixture();f.lost();const initial=await confirmWebReplyCreate(mode56,await preview(f),f.store,f.api);
    expect(initial.kind).toBe('lookup-only');expect(initial.proof.version).toBe(2);const n=f.calls.length;
    for(const m of [mode,{version:1,ownerUserId:'u',schemaVersion:52,mode:'legacy'} as const]){
      const blocked=await lookupWebReplyCreate(m,initial.proof,[address],f.api);expect(blocked.kind).toBe('lookup-only');
    }
    expect(f.calls).toHaveLength(n);
    const sameProcess=await lookupWebReplyCreate(mode56,initial.proof,[address],f.api);expect(sameProcess.kind).toBe('recovered');
    if(sameProcess.kind==='recovered')expect(verifiedReplyMatches(undefined,mode56,sameProcess.input)).toBe(false);
    const reloaded=f.store.list('u')[0],r=await lookupWebReplyCreate(mode56,reloaded,[address],f.api);expect(r.kind).toBe('recovered');
    if(r.kind==='recovered')expect(r.input).toMatchObject({draftId:id,body:candidate.body,to:[recipient],cc:[],bcc:[],inReplyTo:parent,references:parent});
    expect(f.calls.filter(c=>c.path.endsWith('/create/from-source'))).toHaveLength(1);expect(f.calls.filter(c=>c.path.endsWith('/create/operation'))).toHaveLength(2);expect(f.calls.filter(c=>c.path.endsWith('/create')&&c.method==='GET')).toHaveLength(0);
    f.store.dismiss(reloaded);expect(f.store.list('u')).toEqual([]);
  });
  test('durable receipt exact owner/op/hash/kind, active classifier/content/identity/thread and current editor all required',async()=>{
    const f=fixture();f.lost();await confirmWebReplyCreate(mode56,await preview(f),f.store,f.api);const p=f.store.list('u')[0];
    for(const change of [{ownerUserId:'foreign'},{operationId:'other'},{requestSha256:'d'.repeat(64)},{kind:'forward'},{draftAvailability:'unknown'}, {extra:true}]){
      f.change((path,d)=>path.endsWith('/create/operation')?{...d,...change}:d);
      expect((await lookupWebReplyCreate(mode56,p,[address],f.api)).kind).toBe('lookup-only');expect(()=>f.store.dismiss(p)).toThrow();
    }
    f.change((path,d)=>path.endsWith('/draft-lineage')?{...d,kind:'manual'}:d);
    expect((await lookupWebReplyCreate(mode56,p,[address],f.api)).kind).toBe('lookup-only');
    f.change((_path,d)=>d);
    expect((await lookupWebReplyCreate(mode56,p,[],f.api)).kind).toBe('lookup-only');
    f.change((path,d)=>path.endsWith('?active=1')?{...d,message:{...d.message as object,inReplyTo:null,references:null}}:d);
    expect((await lookupWebReplyCreate(mode56,p,[address],f.api)).kind).toBe('lookup-only');f.change((_path,d)=>d);
    f.mutateBody('Different current text');expect((await lookupWebReplyCreate(mode56,p,[address],f.api)).kind).toBe('lookup-only');f.mutateBody(candidate.body);
    let current=true;const api=async(...args:Parameters<typeof f.api>)=>{const res=await f.api(...args);current=false;return res;};
    expect((await lookupWebReplyCreate(mode56,p,[address],api,()=>current)).kind).toBe('lookup-only');
    expect(f.store.list('u')).toHaveLength(1);expect(f.calls.filter(c=>c.path.endsWith('/create/from-source'))).toHaveLength(1);
  });
  test('inactive durable tombstone must be explicitly acknowledged and never selects/adopts draft',async()=>{
    const f=fixture();f.lost();await confirmWebReplyCreate(mode56,await preview(f),f.store,f.api);const p=f.store.list('u')[0];
    f.availability('not-active');const count=f.calls.length,r=await lookupWebReplyCreate(mode56,p,[address],f.api);
    expect(r.kind).toBe('committed-inactive');expect(f.calls.slice(count)).toEqual([{path:'/api/workspace/composition/v2/create/operation',method:'GET'}]);
    expect(f.store.list('u')).toHaveLength(1);const key=[...f.storage.data.keys()][0];
    for(const invalid of [{...p,issuedSchema:55},{...p,version:1},{...p,version:2,issuedSchema:undefined}]){
      f.storage.data.set(key,JSON.stringify(invalid));expect(()=>f.store.list('u')).toThrow();
    }
    f.storage.data.set(key,JSON.stringify(p));f.store.dismiss(r.proof);expect(f.store.list('u')).toEqual([]);
  });
  test('old V1 proof on current56 uses only original transient GET, never guessed durable lineage',async()=>{
    const f=fixture();f.lost();await confirmWebReplyCreate(mode,await previewWebReply(await f.choice(),false,f.api),f.store,f.api);
    const p=f.store.list('u')[0];expect(p.version).toBe(1);const result=await lookupWebReplyCreate(mode56,p,[address],f.api);expect(result.kind).toBe('recovered');
    expect(f.calls.filter(c=>c.path.endsWith('/create/operation'))).toHaveLength(0);expect(f.calls.filter(c=>c.path.endsWith('/draft-lineage'))).toHaveLength(0);expect(f.calls.filter(c=>c.path.endsWith('/create')&&c.method==='GET')).toHaveLength(1);
  });
});
