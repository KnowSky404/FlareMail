import { describe,expect,test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cancelWebTypedDraft,commitWebTypedDraft,lookupWebTypedDraft,prepareWebTypedDraft,readWebTypedDraft,webTypedDraftStore,selectWebForwardDraft,previewWebForwardDraft,prepareWebForwardCreate,cancelWebForwardPreview,selectWebForwardFile,prepareWebForwardCopy,prepareWebReadyFileChange,WebIncompleteDraftFiles,webReadyFileMime,webReadyFileName,type WebReadyFileChange,type WebTypedDraftProof } from './web-typed-draft';
import { requestWebTypedDraft } from './web-real-send';
import type { ComposeInput,MailAttachmentSummary,MailMessage,WorkspaceSnapshot } from '$lib/domain/mail';

const mode={version:1,ownerUserId:'owner',schemaVersion:55,mode:'real-v2'} as const;
const mode56={...mode,schemaVersion:56} as const;
const root='/api/workspace/composition/v1',draft='12345678-1234-4abc-8abc-123456789abc',rev='a'.repeat(64),stamp='2026-12-29T11:00:00.000Z',next='2026-12-29T11:01:00.000Z';
const from={name:'Sender',email:'owner@native.test',addressId:'a',domainId:'d',canSend:true,canReceive:true};
const other={name:'Other alias',email:'alias@native.test',addressId:'b',domainId:'d',canSend:true,canReceive:true};
const address=(c:typeof from)=>({id:c.addressId,domainId:c.domainId,email:c.email,displayName:c.name,lifecycleStatus:'active',sendEnabled:true,isDefaultSender:c.addressId==='a',domainEnabled:true,resendStatus:'verified',resendSendingStatus:'enabled',resendCheckedAt:stamp,resendCheckFailed:false,sendReady:true}) as const satisfies WorkspaceSnapshot['mailIdentityOptions']['addresses'][number];
const directory=[address(from),address(other)];
const to=[{name:'User',email:'to@external.test'}],bcc=[{name:'Private',email:'bcc@external.test'}];
const pin={id:'file1',filename:'note.txt',contentType:'text/plain',size:7,sha256:'b'.repeat(64)};
const file={...pin,inline:false,contentId:null,disposition:'attachment' as const,state:'ready' as const};
const pin2={id:'file2',filename:'photo.png',contentType:'image/png',size:9,sha256:'c'.repeat(64)};
const file2={...pin2,inline:false,contentId:null,disposition:'attachment' as const,state:'ready' as const};
const sourceSubject='Original 中文 e\u0301',forwardSubject='Fwd: '+sourceSubject,forwardBody='\n\n---------- Forwarded message ----------\nText 中文 e\u0301  ';
const inboxSource={entityKind:'inbound',folder:'inbox',source:'inbound',id:'email:source',recipientAddressId:'a',subject:sourceSubject,fromEmail:'wrong@external.test'} as MailMessage;
const sentSource={entityKind:'message',folder:'sent',source:'workspace',id:'sent-source',senderAddressId:'a',subject:sourceSubject,toEmail:'wrong@external.test'} as MailMessage;
const original:ComposeInput={draftId:draft,expectedUpdatedAt:stamp,attachmentRevision:1,senderAddressId:'a',subject:'Subject',body:' Body 中文 ',to,cc:[],bcc,replyTo:[],attachments:[file],inReplyTo:null,references:null};
const admit=async<T>(_key:string,run:()=>Promise<T>):Promise<T>=>run();
const sum=(s:string)=>createHash('sha256').update(s).digest('hex');
class Storage{
  data=new Map<string,string>();get length(){return this.data.size;}key(n:number){return [...this.data.keys()][n]??null;}
  getItem(k:string){return this.data.get(k)??null;}setItem(k:string,v:string){this.data.set(k,v);}removeItem(k:string){this.data.delete(k);}
}
function fixture(initial:ComposeInput=original){
  const storage=new Storage(),store=webTypedDraftStore(storage),calls:{path:string;method?:string;body?:Record<string,unknown>}[]=[];
  let current:ComposeInput=structuredClone(initial),receipt:Record<string,unknown>|null=null,lost=false,mutateAfter:(i:ComposeInput)=>ComposeInput=i=>i;
  let transform:(path:string,data:Record<string,unknown>)=>unknown=(_p,d)=>d;
  let lineage='manual',availability='active',copyCount=0,fileCount=0;
  const api=async(path:string,init?:RequestInit)=>{
    const frame=init?.body instanceof ArrayBuffer?Buffer.from(init.body):undefined;
    const end=frame?4+frame.readUInt32BE(0):0;
    const body=frame?JSON.parse(frame.subarray(4,end).toString('utf8')):init?.body?JSON.parse(String(init.body)):null;
    calls.push({path,method:init?.method,body:body??undefined});
    const sender=current.senderAddressId==='b'?other:from,files=current.attachments??[];
    if(path===root+'/create/senders')return transform(path,{version:1,ownerUserId:'owner',senders:[from,other].map(s=>({name:s.name,email:s.email,addressId:s.addressId,domainId:s.domainId,revision:rev}))});
    if(path.endsWith('?active=1'))return transform(path,{message:{id:current.draftId,folder:'drafts',source:'workspace',senderAddressId:sender.addressId,fromName:sender.name,fromEmail:sender.email,sentAt:current.expectedUpdatedAt,subject:current.subject.trim()||'未命名草稿',body:current.body.trim(),html:'',read:true,starred:false,labels:['Draft'],deliveryStatus:'draft',hasAttachments:files.length>0,toName:'User',toEmail:(current.to as typeof to)?.[0]?.email??'',preview:'Preview',toAddresses:current.to,ccAddresses:current.cc,bccAddresses:current.bcc,replyToAddresses:current.replyTo,inReplyTo:current.inReplyTo,references:current.references},html:'',bodyRevision:current.bodyRevision??null,attachmentRevision:current.attachmentRevision??0,attachments:files,
      receipt:{version:1,ownerUserId:'owner',entityKind:'draft',folder:'drafts',id:current.draftId,status:'active',updatedAt:current.expectedUpdatedAt,bodyRevision:current.bodyRevision??null,attachmentRevision:current.attachmentRevision??0}});
    if(path==='/api/workspace/composition/v2/draft-lineage')return transform(path,{version:1,action:'draft-lineage',ownerUserId:'owner',target:body.target,revision:body.revision,kind:lineage});
    if(path==='/api/workspace/composition/v2/create/operation'){
      const h=new Headers(init?.headers);expect(h.get('x-composition-operation-id')).toBe(receipt?.operationId as string);expect(h.get('x-composition-request-sha256')).toBe(receipt?.requestSha256 as string);
      return transform(path,{version:1,action:'draft-lineage-create',outcome:'committed',ownerUserId:'owner',id:draft,operationId:receipt?.operationId,requestSha256:receipt?.requestSha256,kind:lineage,draftAvailability:availability});
    }
    if(path===root+'/selection'&&body.target.entityKind!=='draft')return transform(path,{version:1,ownerUserId:'owner',target:body.target,revision:rev,subject:sourceSubject,archivedAt:null,from,attachments:[pin]});
    if(path===root+'/preview')return transform(path,{version:1,ownerUserId:'owner',target:body.target,revision:rev,mode:'forward',includeText:true,localOnly:true,draft:{from,to:[],cc:[],subject:forwardSubject,body:forwardBody,inReplyTo:null,references:null,attachments:[]}});
    if(path===root+'/selection')return transform(path,{version:1,ownerUserId:'owner',target:body.target,revision:rev,subject:current.subject,archivedAt:null,from:sender,options:[from,other],to:current.to,cc:current.cc,replyTo:current.replyTo,hasBcc:Array.isArray(current.bcc)&&current.bcc.length>0,body:current.body,updatedAt:current.expectedUpdatedAt,bodyRevision:current.bodyRevision??null,attachmentRevision:current.attachmentRevision??0,attachments:files.map(({id,filename,contentType,size,sha256})=>({id,filename,contentType,size,sha256}))});
    if(path===root+'/attachments/copy/selection'){
      const selected=body.attachmentId==='file2'?pin2:pin;
      return transform(path,{version:1,ownerUserId:'owner',target:body.target,revision:body.revision,attachment:selected,copyRevision:'fc1.'+'e'.repeat(64)});
    }
    if(path===root+'/attachments'&&init?.method==='POST'){
      expect(frame).toBeDefined();expect(new Headers(init.headers).get('content-type')).toBe('application/octet-stream');
      const proof=store.list('owner').find(p=>p.operationId===body.operationId)!;expect(String(proof.kind)).toBe('file-'+body.change.action);
      expect(proof.requestSha256).toBe(createHash('sha256').update(frame!).digest('hex'));
      expect(Object.keys(body).sort()).toEqual(['ownerUserId','target','revision','operationId','expectedUpdatedAt','bodyRevision','attachmentRevision','attachments','change'].sort());
      expect(body.expectedUpdatedAt).toBe(current.expectedUpdatedAt);expect(body.bodyRevision).toBe(current.bodyRevision??null);
      expect(body.attachmentRevision).toBe(current.attachmentRevision);expect(body.revision).toBe(rev);
      expect(body.attachments).toEqual(files.map(({id,filename,contentType,size,sha256})=>({id,filename,contentType,size,sha256})));
      const change=body.change,bytes=frame!.subarray(end);let nextFiles:MailAttachmentSummary[],attachmentId:string;
      if(change.action==='add'){
        expect(change.size).toBe(bytes.length);expect(change.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
        attachmentId='abcdefab-1234-4abc-8abc-123456789ab'+(++fileCount);
        nextFiles=[...files,{id:attachmentId,filename:change.filename,contentType:change.contentType,size:change.size,sha256:change.sha256,inline:false,contentId:null,disposition:'attachment',state:'ready'}];
      }else{
        expect(bytes.length).toBe(0);attachmentId=change.attachmentId;
        nextFiles=change.action==='remove'?files.filter(f=>f.id!==attachmentId):files.map(f=>f.id===attachmentId?{...f,filename:change.filename}:f);
      }
      const updatedAt=new Date(Date.parse(current.expectedUpdatedAt!)+1000).toISOString();
      current={...current,attachments:nextFiles,expectedUpdatedAt:updatedAt,attachmentRevision:(current.attachmentRevision??0)+1};
      receipt={version:1,outcome:'committed',ownerUserId:'owner',entityKind:'draft',folder:'drafts',action:change.action,attachmentId,id:draft,updatedAt,bodyRevision:current.bodyRevision??null,attachmentRevision:current.attachmentRevision,operationId:body.operationId,requestSha256:proof.requestSha256,expiresAt:Number(body.operationId.slice(0,10))+86400};
      current=mutateAfter(current);if(lost)throw Error('file ACK lost');return transform(path,{operation:receipt});
    }
    if(path===root+'/attachments/copy'&&init?.method==='POST'){
      const p=store.list('owner').find(p=>p.operationId===body.operationId)!;
      expect(p.kind).toBe('forward-copy');expect(p.requestSha256).toBe(sum(String(init.body)));expect(body.confirm).toBe(true);
      expect(body.expectedUpdatedAt).toBe(current.expectedUpdatedAt);expect(body.bodyRevision).toBe(current.bodyRevision??null);
      expect(body.attachmentRevision).toBe(current.attachmentRevision);expect(body.revision).toBe(rev);
      expect(body.attachments).toEqual(files.map(({id,filename,contentType,size,sha256})=>({id,filename,contentType,size,sha256})));
      expect(body.source.copyRevision).toBe('fc1.'+'e'.repeat(64));
      copyCount++;const attachmentId='abcdefab-1234-4abc-8abc-123456789ab'+copyCount;
      const updatedAt=new Date(Date.parse(current.expectedUpdatedAt!)+1000).toISOString();
      const appended={...body.source.attachment,id:attachmentId,inline:false,contentId:null,disposition:'attachment',state:'ready'};
      current={...current,attachments:[...files,appended],expectedUpdatedAt:updatedAt,attachmentRevision:(current.attachmentRevision??0)+1};
      receipt={version:1,outcome:'committed',ownerUserId:'owner',entityKind:'draft',folder:'drafts',action:'add',attachmentId,id:draft,updatedAt,bodyRevision:current.bodyRevision??null,attachmentRevision:current.attachmentRevision,operationId:body.operationId,requestSha256:p.requestSha256,expiresAt:Number(body.operationId.slice(0,10))+86400};
      current=mutateAfter(current);if(lost)throw Error('copy ACK lost');return transform(path,{operation:receipt});
    }
    if(init?.method==='POST'&&(path===root+'/create'||path===root+'/create/from-source')||init?.method==='PATCH'&&path===root){
      const p=store.list('owner').find(p=>p.operationId===body.operationId);expect(p).toBeDefined();expect(p!.requestSha256).toBe(sum(String(init?.body)));
      if(path===root+'/create'){
        current={draftId:draft,expectedUpdatedAt:next,attachmentRevision:0,senderAddressId:body.from.addressId,to:body.to,cc:body.cc,bcc:body.bcc,replyTo:[],subject:body.subject,body:body.body,attachments:[],inReplyTo:null,references:null};
      }else if(path===root+'/create/from-source'){
        expect(body.mode).toBe('forward');expect(body.includeText).toBe(true);expect(body.attachments).toEqual([]);
        const t=body.target;const values=['flaremail-candidate-v1','owner',t.entityKind,t.id,t.folder,'a','d',rev,'forward','1','a','d',from.name,from.email,'1','1','0','0',forwardSubject,forwardBody,null,null,'0'];
        expect(body.candidateDigest).toBe(sum(values.map(v=>v===null?'-:':Buffer.byteLength(v)+':'+v).join('')));
        expect(p!.kind).toBe('forward-create');lineage='forward';
        current={draftId:draft,expectedUpdatedAt:next,attachmentRevision:0,senderAddressId:'a',to:[],cc:[],bcc:[],replyTo:[],subject:forwardSubject,body:forwardBody,attachments:[],inReplyTo:null,references:null};
      }else{
        expect(body.expectedUpdatedAt).toBe(current.expectedUpdatedAt);expect(body.bodyRevision).toBe(current.bodyRevision??null);expect(body.attachmentRevision).toBe(current.attachmentRevision);expect(body.attachmentIds).toEqual(files.map(f=>f.id));expect(body.revision).toBe(rev);
        const patch={...body.patch};if('replyToAddressId' in patch){patch.replyTo=patch.replyToAddressId?[{name:other.name,email:other.email}]:[];delete patch.replyToAddressId;}
        current={...current,...patch,expectedUpdatedAt:next};
      }
      receipt={version:1,outcome:'committed',ownerUserId:'owner',entityKind:'draft',folder:'drafts',id:draft,updatedAt:next,bodyRevision:current.bodyRevision??null,attachmentRevision:current.attachmentRevision,operationId:body.operationId,requestSha256:p!.requestSha256,expiresAt:Number(body.operationId.slice(0,10))+86400,...(path===root+'/create'||path===root+'/create/from-source'?{action:'create'}:{})};
      current=mutateAfter(current);if(lost)throw Error('response lost');return transform(path,{operation:receipt});
    }
    if(init?.method==='GET'&&(path===root+'/create'||path===root+'?entityKind=draft&folder=drafts&id='+draft||path===root+'/attachments?entityKind=draft&folder=drafts&id='+draft)){
      const h=new Headers(init.headers);expect(h.get('x-composition-operation-id')).toBe(receipt?.operationId as string);expect(h.get('x-composition-request-sha256')).toBe(receipt?.requestSha256 as string);
      return transform(path,{operation:receipt});
    }
    throw Error('unexpected');
  };
  const prepare=(input=original,m=mode as typeof mode|typeof mode56)=>prepareWebTypedDraft(m,input.draftId===undefined?'manual-new':'existing-draft',input,directory,api);
  const run=async(input:ComposeInput,m=mode as typeof mode|typeof mode56)=>{const p=await prepare(input,m);if(p.kind!=='planned')throw Error('not planned');return commitWebTypedDraft(m,p.plan,store,directory,api,()=>true,admit);};
  return {storage,store,calls,api,prepare,run,lose:()=>{lost=true;},transform:(f:typeof transform)=>{transform=f;},mutate:(f:typeof mutateAfter)=>{mutateAfter=f;},replace:(f:typeof mutateAfter)=>{current=f(current);},lineage:(v:string)=>{lineage=v;},availability:(v:string)=>{availability=v;}};
}
const writes=(f:ReturnType<typeof fixture>)=>f.calls.filter(c=>c.method==='PATCH'||c.method==='POST'&&(c.path===root+'/create'||c.path===root+'/create/from-source'||c.path===root+'/attachments/copy'||c.path===root+'/attachments'));
const fresh:ComposeInput={senderAddressId:'a',subject:'',body:'  Draft text 中文  ',to,cc:[],bcc,replyTo:[]};

describe('typed Web draft save without legacy fallback',()=>{
  test('new manual sender selection, one explicit create, exact canonical body and proof before write',async()=>{
    const f=fixture(fresh),p=await f.prepare(fresh);expect(p.kind).toBe('planned');expect(writes(f)).toEqual([]);if(p.kind!=='planned')throw Error();
    const result=await commitWebTypedDraft(mode,p.plan,f.store,directory,f.api,()=>true,admit);
    expect(result.kind).toBe('saved');if(result.kind!=='saved')throw Error();
    expect(result.draft.content).toMatchObject({body:fresh.body,subject:'',bcc,to});expect(result.draft.message.subject).toBe('');
    expect(f.calls[0].path).toBe(root+'/create/senders');expect(writes(f)).toHaveLength(1);
    const proof=f.store.list('owner')[0];expect(JSON.stringify(proof)).not.toMatch(/external\.test|Draft text|中文/);expect(proof.kind).toBe('create');
    expect(()=>f.store.dismiss(proof)).toThrow();f.store.dismiss(result.proof);expect(f.store.list('owner')).toEqual([]);
    await expect(commitWebTypedDraft(mode,p.plan,f.store,directory,f.api,()=>true,admit)).rejects.toMatchObject({code:'WEB_TYPED_DRAFT_REQUIRED'});
  });
  test('same exact draft is unchanged; changed body preserves omitted or unchanged Bcc and ordered pins',async()=>{
    const f=fixture();const same=await f.prepare();expect(same.kind).toBe('unchanged');expect(writes(f)).toHaveLength(0);
    const result=await f.run({...original,body:'Edited exact ',bcc:undefined});
    expect(result.kind).toBe('saved');const command=writes(f)[0].body!;
    expect(command.patch).toEqual({body:'Edited exact '});expect(command.attachmentIds).toEqual(['file1']);
    if(result.kind==='saved')expect(result.draft.content.bcc).toEqual(bcc);
  });
  test('explicit Bcc replacement only, with exact sender/reply-to choice and identity readback',async()=>{
    const f=fixture();const result=await f.run({...original,bcc:[],senderAddressId:'b',replyTo:[{name:other.name,email:other.email}]});
    expect(writes(f)[0].body!.patch).toEqual({bcc:[],senderAddressId:'b',replyToAddressId:'b'});
    expect(result.kind).toBe('saved');if(result.kind==='saved'){expect(result.draft.target.addressId).toBe('b');expect(result.draft.content.bcc).toEqual([]);}
  });
  test('strict scoped reads stop malformed/foreign receipts, hidden Bcc ambiguity, stale pins and rich content before any write',async()=>{
    for(const tweak of [(p:string,d:Record<string,unknown>)=>p.endsWith('?active=1')?{...d,receipt:{...d.receipt as object,ownerUserId:'foreign'}}:d,
      (p:string,d:Record<string,unknown>)=>p===root+'/selection'?{...d,hasBcc:false}:d,
      (p:string,d:Record<string,unknown>)=>p===root+'/selection'?{...d,revision:'bad'}:d,
      (p:string,d:Record<string,unknown>)=>p.endsWith('?active=1')?{...d,attachments:[{...file,downloadUrl:'https://outside.invalid/'}]}:d,
      (p:string,d:Record<string,unknown>)=>p===root+'/selection'?{...d,body:'different'}:d]){
      const f=fixture();f.transform(tweak);await expect(f.prepare({...original,body:'edit'})).rejects.toMatchObject({code:'WEB_TYPED_DRAFT_REQUIRED'});expect(writes(f)).toHaveLength(0);
    }
    for(const input of [{...original,expectedUpdatedAt:next},{...original,attachments:[]},{...original,references:'<other@example.test>'},{...original,html:'<b>rich</b>'},{...original,to:['bad mail']}]){const f=fixture();await expect(f.prepare(input)).rejects.toMatchObject({code:'WEB_TYPED_DRAFT_REQUIRED'});expect(writes(f)).toHaveLength(0);}
  });
  test('creates and patches lost responses recovered only with exact operation GET, no second write',async()=>{
    for(const create of [true,false]){
      const f=fixture(create?fresh:original);f.lose();
      const result=await f.run(create?fresh:{...original,body:'patch'});
      expect(result.kind).toBe('lookup-only');expect(f.store.blocked('owner',create?null:draft)).toBe(true);
      const p=f.store.list('owner')[0];expect(()=>f.store.dismiss(p)).toThrow();
      const found=await lookupWebTypedDraft(mode,p,directory,f.api);expect(found.kind).toBe('saved');
      expect(writes(f)).toHaveLength(1);expect(f.calls.filter(c=>c.method==='GET'&&(c.path===root+'/create'||c.path.includes('?entityKind=draft')))).toHaveLength(1);
      if(found.kind==='saved')f.store.dismiss(found.proof);expect(f.store.list('owner')).toEqual([]);
    }
  });
  test('mismatched result/readback remains pending; fresh same-owner proof blocks repeated create or patch',async()=>{
    const f=fixture();f.mutate(i=>({...i,body:'different'}));
    const result=await f.run({...original,body:'expected'});expect(result.kind).toBe('lookup-only');
    const p=f.store.list('owner')[0];expect((await lookupWebTypedDraft(mode,p,directory,f.api)).kind).toBe('lookup-only');expect(writes(f)).toHaveLength(1);expect(f.store.remember({...p,operationId:p.operationId.slice(0,11)+crypto.randomUUID()})).toBe(false);
    await expect(lookupWebTypedDraft({...mode,ownerUserId:'other'},p,directory,f.api)).rejects.toMatchObject({code:'WEB_TYPED_DRAFT_REQUIRED'});
  });
  test('cancel/read-only and auth generation change avoid write or readback; forged or unsettled proof cannot dismiss',async()=>{
    const f=fixture();const p=await f.prepare({...original,body:'change'});if(p.kind!=='planned')throw Error();
    cancelWebTypedDraft(p.plan);await expect(commitWebTypedDraft(mode,p.plan,f.store,directory,f.api,()=>true,admit)).rejects.toThrow();expect(writes(f)).toEqual([]);
    const g=fixture();const planned=await g.prepare({...original,body:'change'});if(planned.kind!=='planned')throw Error();
    await expect(commitWebTypedDraft(mode,planned.plan,g.store,directory,g.api,()=>false,admit)).rejects.toThrow();expect(writes(g)).toEqual([]);
    const h=fixture();let active=true;const hp=await h.prepare({...original,body:'change'});if(hp.kind!=='planned')throw Error();
    const result=await commitWebTypedDraft(mode,hp.plan,h.store,directory,async(path,init)=>{const r=await h.api(path,init);if(init?.method==='PATCH')active=false;return r;},()=>active,admit);
    expect(result.kind).toBe('lookup-only');expect(h.calls.at(-1)?.method).toBe('PATCH');expect(h.store.list('owner')).toHaveLength(1);expect(()=>h.store.dismiss(result.proof)).toThrow();
    const corrupt={...result.proof,body:'private text'} as WebTypedDraftProof;expect(h.store.remember(corrupt)).toBe(false);
  });
  test('competing owner lock is refused before proof or network; no queued write',async()=>{
    const f=fixture(fresh),p=await f.prepare(fresh);if(p.kind!=='planned')throw Error();
    const denied=async<T>(name:string,_run:()=>Promise<T>):Promise<T>=>{expect(name).toBe('flaremail:typed-draft-write:owner');throw Error('lock held');};
    await expect(commitWebTypedDraft(mode,p.plan,f.store,directory,f.api,()=>true,denied)).rejects.toThrow('lock held');
    expect(f.store.list('owner')).toEqual([]);expect(writes(f)).toEqual([]);
    await expect(commitWebTypedDraft(mode,p.plan,f.store,directory,f.api,()=>true,admit)).rejects.toThrow();
  });
  test('56 new create requires current manual lineage and pins issued schema; unknown lineage never adopts',async()=>{
    const f=fixture(fresh),r=await f.run(fresh,mode56);expect(r.kind).toBe('saved');
    expect(r.proof.issuedSchema).toBe(56);if(r.kind==='saved')expect(r.draft.lineage).toBe('manual');
    const g=fixture(fresh);g.lineage('unknown');const bad=await g.run(fresh,mode56);expect(bad.kind).toBe('lookup-only');expect(g.store.list('owner')).toHaveLength(1);
    const k=fixture(fresh);const p=await k.prepare(fresh,mode56);if(p.kind!=='planned')throw Error();
    await expect(commitWebTypedDraft(mode,p.plan,k.store,directory,k.api,()=>true,admit)).rejects.toThrow();
    await expect(commitWebTypedDraft(mode56,p.plan,k.store,directory,k.api,()=>true,admit)).rejects.toThrow();expect(writes(k)).toEqual([]);
  });
  test('56 lost create uses exact durable GET and fresh lineage/content, not V1; rollback fails closed',async()=>{
    const f=fixture(fresh);f.lose();const r=await f.run(fresh,mode56);expect(r.kind).toBe('lookup-only');const p=f.store.list('owner')[0],last=f.calls.length;
    expect((await lookupWebTypedDraft(mode,p,directory,f.api)).kind).toBe('lookup-only');expect(f.calls).toHaveLength(last);
    const recovered=await lookupWebTypedDraft(mode56,p,directory,f.api);expect(recovered.kind).toBe('saved');
    expect(f.calls.filter(x=>x.path==='/api/workspace/composition/v2/create/operation')).toHaveLength(1);
    expect(f.calls.filter(x=>x.path===root+'/create'&&x.method==='GET')).toEqual([]);
    if(recovered.kind==='saved')expect(recovered.draft.lineage).toBe('manual');
    expect(writes(f)).toHaveLength(1);
  });
  test('56 durable inactive is committed but non-adoptable; malformed kind/owner or changed current content remain lookup-only',async()=>{
    const f=fixture(fresh);f.lose();await f.run(fresh,mode56);const p=f.store.list('owner')[0];f.availability('not-active');
    const n=f.calls.length,r=await lookupWebTypedDraft(mode56,p,directory,f.api);expect(r.kind).toBe('committed-inactive');expect(f.calls.length-n).toBe(1);
    if(r.kind==='committed-inactive')expect(r.id).toBe(draft);
    f.store.dismiss(r.proof);expect(f.store.list('owner')).toEqual([]);expect(writes(f)).toHaveLength(1);
    for(const mutate of [(d:Record<string,unknown>)=>({...d,kind:'forward'}),(d:Record<string,unknown>)=>({...d,ownerUserId:'foreign'}),(d:Record<string,unknown>)=>({...d,requestSha256:'f'.repeat(64)})]){
      const g=fixture(fresh);g.lose();await g.run(fresh,mode56);const gp=g.store.list('owner')[0];
      g.transform((path,d)=>path==='/api/workspace/composition/v2/create/operation'?mutate(d):d);
      expect((await lookupWebTypedDraft(mode56,gp,directory,g.api)).kind).toBe('lookup-only');expect(writes(g)).toHaveLength(1);
    }
    const h=fixture(fresh);h.lose();h.mutate(i=>({...i,body:'different'}));await h.run(fresh,mode56);
    expect((await lookupWebTypedDraft(mode56,h.store.list('owner')[0],directory,h.api)).kind).toBe('lookup-only');
  });
  test('55-issued proof on56 still uses V1 and returns unknown lineage, never durable fallback',async()=>{
    const f=fixture(fresh);f.lose();const r=await f.run(fresh,mode);expect(r.kind).toBe('lookup-only');f.lineage('unknown');
    const p=f.store.list('owner')[0];expect(p.issuedSchema).toBe(55);
    const restored=await lookupWebTypedDraft(mode56,p,directory,f.api);expect(restored.kind).toBe('saved');if(restored.kind==='saved')expect(restored.draft.lineage).toBe('unknown');
    expect(f.calls.filter(x=>x.path===root+'/create'&&x.method==='GET')).toHaveLength(1);
    expect(f.calls.filter(x=>x.path==='/api/workspace/composition/v2/create/operation')).toEqual([]);
    // No deployed pre-issuedSchema proof exists; malformed old local state
    // must fail closed rather than be guessed as a newer schema.
    const key=[...f.storage.data.keys()][0],raw=JSON.parse(f.storage.data.get(key)!);delete raw.issuedSchema;f.storage.data.set(key,JSON.stringify(raw));
    expect(()=>f.store.list('owner')).toThrow();
  });
  test('ordinary strict requester denies external, legacy, send, malformed paths and wrong methods before fetch',()=>{
    for(const [path,method] of [
      ['https://outside.invalid/api/workspace/composition/v1/create','POST'],['/api/send','POST'],['/api/workspace/drafts','POST'],
      [root+'/create','DELETE'],[root+'/preview','GET'],[root+'/create/from-source','GET'],[root+'/create/from-source','PATCH'],[root+'/attachments/copy','GET'],[root+'/attachments/copy/selection','GET'],[root+'/attachments?entityKind=draft&folder=drafts&id=../bad','GET'],[root+'/attachments/export','POST'],[root+'/create/senders','POST'],[root+'/selection','GET'],[root+'?entityKind=draft&folder=drafts&id=../x','GET'],
      [root+'?entityKind=draft&folder=drafts&id=email:abc','GET'],[root+'?entityKind=draft&folder=drafts&id=draft\n','GET'],
      ['/api/workspace/drafts/..?active=1','GET'],['/api/workspace/drafts/email:abc?active=1','GET'],['/api/workspace/drafts/d1?active=1\n','GET']
    ])expect(()=>requestWebTypedDraft(path,{method})).toThrow();
  });
  test('readback exposes only canonical safe detail fields, no projected or extraneous data',async()=>{
    const f=fixture();f.transform((p,d)=>p.endsWith('?active=1')?{...d,message:{...d.message as object,externalReadUrl:'https://outside.invalid/example'}}:d);
    const v=await readWebTypedDraft(mode,draft,directory,f.api);expect(v.message.body).toBe(original.body);
    expect('externalReadUrl' in v.message).toBe(false);expect(v.content.attachments).toEqual([pin]);
  });
  test('explicit manual-new intent is mandatory; missing or empty draft ID does not convert source/edit into manual',async()=>{
    const f=fixture(fresh);
    for(const [intent,input] of [['existing-draft',fresh],['manual-new',{...fresh,draftId:''}],['manual-new',original],['reply',fresh],['forward',fresh]] as const){
      await expect(prepareWebTypedDraft(mode,intent as 'manual-new'|'existing-draft',input,directory,f.api)).rejects.toMatchObject({code:'WEB_TYPED_DRAFT_REQUIRED'});
    }
    expect(f.calls).toEqual([]);
  });
  test('legacy lanes never call typed draft writes; no stored scope inferred from address',async()=>{
    const f=fixture();await expect(prepareWebTypedDraft({version:1,ownerUserId:'owner',schemaVersion:52,mode:'legacy'},'manual-new',fresh,directory,f.api)).rejects.toThrow();
    await expect(readWebTypedDraft({...mode,ownerUserId:'foreign'},draft,directory,f.api)).rejects.toThrow();expect(writes(f)).toEqual([]);
  });
});


describe('typed Web text-only Forward with durable lineage',()=>{
  async function prepare(f:ReturnType<typeof fixture>,source=inboxSource){
    const choice=await selectWebForwardDraft(mode56,source,directory,f.api);
    const preview=await previewWebForwardDraft(mode56,choice,f.api);return {choice,preview};
  }
  test('exact Inbox and Sent selection, explicit forward text candidate, no write or recipient/file carry-over before confirm',async()=>{
    for(const source of [inboxSource,sentSource]){
      const f=fixture(fresh),{choice,preview}=await prepare(f,source);
      expect(JSON.stringify(choice.target)).toBe(JSON.stringify({entityKind:source.entityKind,folder:source.folder,id:source.id,addressId:'a',domainId:'d'}));
      expect(preview.subject).toBe(forwardSubject);expect(preview.body).toBe(forwardBody);
      expect(writes(f)).toEqual([]);expect(f.store.list('owner')).toEqual([]);
      const plan=prepareWebForwardCreate(mode56,preview);expect(plan.kind).toBe('forward-create');
      expect(()=>prepareWebForwardCreate(mode56,preview)).toThrow();
      const r=await commitWebTypedDraft(mode56,plan,f.store,directory,f.api,()=>true,admit);
      expect(r.kind).toBe('saved');if(r.kind!=='saved')throw Error();
      expect(r.draft.lineage).toBe('forward');expect(r.draft.content).toMatchObject({subject:forwardSubject,body:forwardBody,to:[],cc:[],bcc:[],replyTo:[],attachments:[],inReplyTo:null,references:null});
      const p=f.store.list('owner')[0];expect(p.kind).toBe('forward-create');expect(p.issuedSchema).toBe(56);expect(p.draftId).toBeNull();expect(JSON.stringify(p)).not.toMatch(/Original|Text|中文|external\.test|email:source|sent-source/);
      expect(writes(f)).toHaveLength(1);f.store.dismiss(r.proof);
      await expect(commitWebTypedDraft(mode56,plan,f.store,directory,f.api,()=>true,admit)).rejects.toThrow();
    }
  });
  test('requires exact schema56, known current type/folder/owner, nonarchived controlled identity and nonforged selection',async()=>{
    const f=fixture(fresh);
    await expect(selectWebForwardDraft(mode,inboxSource,directory,f.api)).rejects.toThrow();
    for(const source of [{...inboxSource,archivedAt:stamp},{...inboxSource,quarantinedAt:stamp},{...inboxSource,ownerUserId:'foreign'},{...inboxSource,entityKind:undefined},{...inboxSource,folder:'sent'},{...inboxSource,recipientAddressId:'missing'},{...sentSource,id:'email:wrong'}] as MailMessage[])
      await expect(selectWebForwardDraft(mode56,source,directory,f.api)).rejects.toThrow();
    expect(f.calls).toEqual([]);
    const {choice}=await prepare(f);
    await expect(previewWebForwardDraft(mode56,{...choice},f.api)).rejects.toThrow();
    for(const change of [{ownerUserId:'foreign'},{archivedAt:stamp},{revision:'bad'},{from:{...from,canSend:false}},{target:{...choice.target,addressId:'b'}}]){
      f.transform((p,d)=>p===root+'/selection'?{...d,...change}:d);
      await expect(selectWebForwardDraft(mode56,inboxSource,directory,f.api)).rejects.toThrow();
    }
    expect(writes(f)).toEqual([]);
  });
  test('denies mutated preview, recipient/thread/file injection, wrong subject, unverified localOnly and cancelled/forged grants',async()=>{
    const f=fixture(fresh),choice=await selectWebForwardDraft(mode56,inboxSource,directory,f.api);
    for(const change of [{to},{cc:to},{inReplyTo:'<parent@external.test>'},{references:'<parent@external.test>'},{attachments:[pin]},{subject:'Re: wrong'},{body:'unreviewed'},{from:other}]){
      f.transform((p,d)=>p===root+'/preview'?{...d,draft:{...d.draft as object,...change}}:d);
      await expect(previewWebForwardDraft(mode56,choice,f.api)).rejects.toThrow();
    }
    f.transform((p,d)=>p===root+'/preview'?{...d,localOnly:false}:d);
    await expect(previewWebForwardDraft(mode56,choice,f.api)).rejects.toThrow();
    f.transform((_p,d)=>d);const preview=await previewWebForwardDraft(mode56,choice,f.api);
    expect(()=>prepareWebForwardCreate(mode56,{...preview})).toThrow();cancelWebForwardPreview(preview);
    expect(()=>prepareWebForwardCreate(mode56,preview)).toThrow();expect(writes(f)).toEqual([]);
  });
  test('lost create ACK: exact durable forward receipt only, rollback denied without network, wrong kind/content stay unresolved',async()=>{
    const f=fixture(fresh),{preview}=await prepare(f);f.lose();
    const r=await commitWebTypedDraft(mode56,prepareWebForwardCreate(mode56,preview),f.store,directory,f.api,()=>true,admit);
    expect(r.kind).toBe('lookup-only');const proof=f.store.list('owner')[0],n=f.calls.length;
    expect((await lookupWebTypedDraft(mode,proof,directory,f.api)).kind).toBe('lookup-only');expect(f.calls).toHaveLength(n);
    f.lineage('manual');expect((await lookupWebTypedDraft(mode56,proof,directory,f.api)).kind).toBe('lookup-only');expect(()=>f.store.dismiss(proof)).toThrow();
    f.lineage('forward');f.transform((p,d)=>p===root+'/selection'?{...d,body:'tampered'}:d);
    expect((await lookupWebTypedDraft(mode56,proof,directory,f.api)).kind).toBe('lookup-only');
    f.transform((_p,d)=>d);
    const recovered=await lookupWebTypedDraft(mode56,proof,directory,f.api);
    expect(recovered.kind).toBe('saved');if(recovered.kind==='saved')expect(recovered.draft.content.body).toBe(forwardBody);
    f.store.dismiss(recovered.proof);expect(f.store.list('owner')).toEqual([]);expect(writes(f)).toHaveLength(1);
    expect(f.calls.filter(x=>x.path===root+'/create'&&x.method==='GET')).toEqual([]);
  });
  test('durable inactive result needs explicit acknowledgment; strict proof shape prevents downgrade or duplicate create',async()=>{
    const f=fixture(fresh),{preview}=await prepare(f);f.lose();
    await commitWebTypedDraft(mode56,prepareWebForwardCreate(mode56,preview),f.store,directory,f.api,()=>true,admit);
    const p=f.store.list('owner')[0],again=await prepare(f);
    await expect(commitWebTypedDraft(mode56,prepareWebForwardCreate(mode56,again.preview),f.store,directory,f.api,()=>true,admit)).rejects.toThrow();
    const key=[...f.storage.data.keys()][0];f.storage.data.set(key,JSON.stringify({...p,issuedSchema:55}));expect(()=>f.store.list('owner')).toThrow();
    f.storage.data.set(key,JSON.stringify(p));f.availability('not-active');
    const inactive=await lookupWebTypedDraft(mode56,f.store.list('owner')[0],directory,f.api);
    expect(inactive.kind).toBe('committed-inactive');expect(writes(f)).toHaveLength(1);
    expect(f.store.list('owner')).toHaveLength(1);f.store.dismiss(inactive.proof);expect(f.store.list('owner')).toEqual([]);
  });
});


describe('same-window typed original Forward file copy',()=>{
  async function direct(f:ReturnType<typeof fixture>){
    const selection=await selectWebForwardDraft(mode56,inboxSource,directory,f.api);
    const preview=await previewWebForwardDraft(mode56,selection,f.api);
    const result=await commitWebTypedDraft(mode56,prepareWebForwardCreate(mode56,preview),f.store,directory,f.api,()=>true,admit);
    if(result.kind!=='saved'||!result.forwardBinding)throw Error('direct forward binding missing');
    f.store.dismiss(result.proof);return result.forwardBinding;
  }
  async function choose(f:ReturnType<typeof fixture>,binding:Awaited<ReturnType<typeof direct>>,visible:MailAttachmentSummary=file){
    return selectWebForwardFile(mode56,binding,visible,f.api);
  }
  const observe=(f:ReturnType<typeof fixture>)=>readWebTypedDraft(mode56,draft,directory,f.api);
  async function planCopy(f:ReturnType<typeof fixture>,selected:Awaited<ReturnType<typeof choose>>){
    return prepareWebForwardCopy(mode56,selected,await observe(f),directory,f.api);
  }
  test('explicit current source metadata and destination, one copy POST, server-generated new ID and ordered pins',async()=>{
    const f=fixture(fresh),binding=await direct(f),selected=await choose(f,binding,{...file,downloadUrl:'https://outside.invalid/never-read'}),plan=await planCopy(f,selected);
    expect(writes(f)).toHaveLength(1);expect(plan.kind).toBe('forward-copy');expect(f.store.list('owner')).toEqual([]);
    const r=await commitWebTypedDraft(mode56,plan,f.store,directory,f.api,()=>true,admit);
    expect(r.kind).toBe('saved');if(r.kind!=='saved')throw Error();expect(r.draft.lineage).toBe('forward');expect(r.draft.attachmentRevision).toBe(1);
    expect(r.draft.content.attachments[0].id).not.toBe(file.id);expect(r.draft.content.attachments[0]).toMatchObject({filename:file.filename,sha256:file.sha256,size:file.size});
    expect(r.draft.content.body).toBe(forwardBody);expect(r.draft.content.to).toEqual([]);expect(r.proof.kind).toBe('forward-copy');
    expect(JSON.stringify(r.proof)).not.toMatch(/note\.txt|file1|中文|Original|outside\.invalid|email:source/);
    const command=writes(f).at(-1)!.body!;expect(command.source).toMatchObject({target:{id:inboxSource.id,addressId:'a',domainId:'d'},attachment:pin});
    expect(JSON.stringify(command)).not.toContain('outside.invalid');
    f.store.dismiss(r.proof);await expect(choose(f,binding)).rejects.toThrow();
    const second=await choose(f,binding,file2),next=await planCopy(f,second);
    const r2=await commitWebTypedDraft(mode56,next,f.store,directory,f.api,()=>true,admit);
    expect(r2.kind).toBe('saved');if(r2.kind==='saved'){expect(r2.draft.attachmentRevision).toBe(2);expect(r2.draft.content.attachments.map(x=>x.filename)).toEqual([file.filename,file2.filename]);expect(r2.draft.content.attachments[0].id).toBe(r.draft.content.attachments[0].id);}
    expect(writes(f)).toHaveLength(3);
  });
  test('forged or current-incompatible bindings, invalid visible files/selection, nonforward dest and duplicate plans do not write',async()=>{
    const f=fixture(fresh),b=await direct(f),n=writes(f).length;
    await expect(choose(f,{...b})).rejects.toThrow();
    await expect(selectWebForwardFile(mode,b,file,f.api)).rejects.toThrow();
    for(const bad of [{...file,id:undefined},{...file,inline:true},{...file,contentId:'cid'},{...file,state:'failed'},{...file,filename:'wrong.txt'},{...file,sha256:'d'.repeat(64)},{...file,size:1}] as MailAttachmentSummary[])
      await expect(choose(f,b,bad)).rejects.toThrow();
    for(const change of [{ownerUserId:'foreign'},{copyRevision:'fc1.bad'},{revision:'d'.repeat(64)},{target:{...b.source.target,addressId:'b'}},{attachment:{...pin,filename:'wrong.txt'}}]){
      f.transform((p,d)=>p.endsWith('/copy/selection')?{...d,...change}:d);await expect(choose(f,b)).rejects.toThrow();
    }
    f.transform((_p,d)=>d);
    const selected=await choose(f,b);await expect(planCopy(f,{...selected})).rejects.toThrow();
    f.lineage('manual');await expect(planCopy(f,selected)).rejects.toThrow();f.lineage('forward');
    const p1=await planCopy(f,await choose(f,b)),p2=await planCopy(f,await choose(f,b));
    expect(writes(f)).toHaveLength(n);
    const saved=await commitWebTypedDraft(mode56,p1,f.store,directory,f.api,()=>true,admit);expect(saved.kind).toBe('saved');f.store.dismiss(saved.proof);
    await expect(commitWebTypedDraft(mode56,p2,f.store,directory,f.api,()=>true,admit)).rejects.toThrow();
    expect(writes(f)).toHaveLength(n+1);
  });
  test('other-client changes after exact observed destination prevent preparation instead of adopting a newer saved draft',async()=>{
    for(const changed of [
      (d:ComposeInput)=>({...d,body:'Other client changed body',expectedUpdatedAt:'2026-12-29T11:02:00.000Z'}),
      (d:ComposeInput)=>({...d,to:[{name:'Other',email:'other@external.test'}],expectedUpdatedAt:'2026-12-29T11:02:00.000Z'}),
      (d:ComposeInput)=>({...d,attachments:[file2],attachmentRevision:1,expectedUpdatedAt:'2026-12-29T11:02:00.000Z'})
    ]){
      const f=fixture(fresh),b=await direct(f),expected=await observe(f),selected=await choose(f,b);
      f.replace(changed);
      await expect(prepareWebForwardCopy(mode56,selected,expected,directory,f.api)).rejects.toThrow();
      expect(writes(f)).toHaveLength(1);expect(f.store.list('owner')).toEqual([]);
    }
    const f=fixture(fresh),b=await direct(f),expected=await observe(f),selected=await choose(f,b);
    await expect(prepareWebForwardCopy(mode56,selected,{...expected,revision:'d'.repeat(64)},directory,f.api)).rejects.toThrow();
    expect(writes(f)).toHaveLength(1);
  });
  test('unknown copy result keeps exact proof, current ordered pins and content required on receipt GET, no second write or binding on lookup',async()=>{
    const f=fixture(fresh),b=await direct(f),plan=await planCopy(f,await choose(f,b));f.lose();
    const r=await commitWebTypedDraft(mode56,plan,f.store,directory,f.api,()=>true,admit);expect(r.kind).toBe('lookup-only');
    const p=f.store.list('owner')[0],n=f.calls.length;expect(p.kind).toBe('forward-copy');
    expect((await lookupWebTypedDraft(mode,p,directory,f.api)).kind).toBe('lookup-only');expect(f.calls).toHaveLength(n);
    await expect(choose(f,b)).rejects.toThrow();
    f.transform((path,d)=>path.startsWith(root+'/attachments?')?{operation:{...d.operation as object,attachmentId:'abcdefab-1234-4abc-8abc-123456789ab9'}}:d);
    expect((await lookupWebTypedDraft(mode56,p,directory,f.api)).kind).toBe('lookup-only');
    f.transform((path,d)=>path===root+'/selection'?{...d,body:'Tampered'}:d);
    expect((await lookupWebTypedDraft(mode56,p,directory,f.api)).kind).toBe('lookup-only');
    f.transform((_path,d)=>d);const recovered=await lookupWebTypedDraft(mode56,p,directory,f.api);
    expect(recovered.kind).toBe('saved');if(recovered.kind==='saved')expect(recovered.forwardBinding).toBeUndefined();
    expect(writes(f)).toHaveLength(2);f.store.dismiss(recovered.proof);await expect(choose(f,b)).rejects.toThrow();
    const lost=fixture(fresh);lost.lose();const preview=await previewWebForwardDraft(mode56,await selectWebForwardDraft(mode56,inboxSource,directory,lost.api),lost.api);
    const initial=await commitWebTypedDraft(mode56,prepareWebForwardCreate(mode56,preview),lost.store,directory,lost.api,()=>true,admit);
    const reopened=await lookupWebTypedDraft(mode56,initial.proof,directory,lost.api);
    expect(reopened.kind).toBe('saved');if(reopened.kind==='saved')expect(reopened.forwardBinding).toBeUndefined();
  });
  test('missing/expired receipt stays lookup-only; schema55 proof and duplicate same binding never write',async()=>{
    const f=fixture(fresh),b=await direct(f);
    const selected=await choose(f,b);const canceled=await planCopy(f,selected);cancelWebTypedDraft(canceled);
    const plan=await planCopy(f,await choose(f,b));f.lose();
    await commitWebTypedDraft(mode56,plan,f.store,directory,f.api,()=>true,admit);
    const p=f.store.list('owner')[0],key=[...f.storage.data.keys()][0];
    f.storage.data.set(key,JSON.stringify({...p,issuedSchema:55}));expect(()=>f.store.list('owner')).toThrow();f.storage.data.set(key,JSON.stringify(p));
    f.transform((path,d)=>{if(path.startsWith(root+'/attachments?'))throw Error('expired');return d;});
    expect((await lookupWebTypedDraft(mode56,f.store.list('owner')[0],directory,f.api)).kind).toBe('lookup-only');expect(f.store.list('owner')).toHaveLength(1);
    expect(writes(f)).toHaveLength(2);await expect(choose(f,b)).rejects.toThrow();
  });
});


describe('ready-file binary typed actions from exact saved editor',()=>{
  test('browser local file metadata never silently changes the user-selected filename',()=>{
    for(const name of ['报告.pdf','document.txt','a b.bin'])expect(webReadyFileName(name)).toBe(true);
    for(const name of ['ｆｏｏ.txt','../note.txt','a?.txt',' note.txt','note.txt ','a\u0000.txt'])expect(webReadyFileName(name)).toBe(false);
    for(const type of ['', 'unknown', 'text/plain; charset=utf-8', 'invalid/invalid/format'])expect(webReadyFileMime(type)).toBe('application/octet-stream');
    expect(webReadyFileMime(' Image/PNG ')).toBe('image/png');
  });
  test('binary path rejects loose JSON, wrong media type and query/external methods before fetch',()=>{
    for(const init of [{method:'POST',body:'{}',headers:{'content-type':'application/json'}},{method:'POST',body:new ArrayBuffer(8),headers:{'content-type':'application/json'}},{method:'POST',body:new ArrayBuffer(3),headers:{'content-type':'application/octet-stream'}},{method:'POST',body:new ArrayBuffer(4+16*1024+8*1024*1024+1),headers:{'content-type':'application/octet-stream'}},{method:'GET'},{method:'PUT',body:new ArrayBuffer(8),headers:{'content-type':'application/octet-stream'}}])expect(()=>requestWebTypedDraft(root+'/attachments',init)).toThrow();
    expect(()=>requestWebTypedDraft(root+'/attachments?extra=1',{method:'POST',body:new ArrayBuffer(8),headers:{'content-type':'application/octet-stream'}})).toThrow();
  });
  const observe=(f:ReturnType<typeof fixture>,m=mode56 as typeof mode56|typeof mode)=>readWebTypedDraft(m,draft,directory,f.api);
  const edit=async(f:ReturnType<typeof fixture>,change:WebReadyFileChange,m=mode56 as typeof mode56|typeof mode)=>{
    const before=await observe(f,m);return prepareWebReadyFileChange(m,before,change,directory,f.api);
  };
  const commit=(f:ReturnType<typeof fixture>,plan:Awaited<ReturnType<typeof edit>>,m=mode56 as typeof mode56|typeof mode)=>commitWebTypedDraft(m,plan,f.store,directory,f.api,()=>true,admit);
  test('binary add then rename and remove preserve canonical roles, body, lineage and ordered file pins',async()=>{
    for(const schema of [53,54,55,56]){
      const m={...mode56,schemaVersion:schema} as unknown as typeof mode56,f=fixture();
      const bytes=new Uint8Array([0,255,13,10,1]),wanted=createHash('sha256').update(bytes).digest('hex');
      const plan=await edit(f,{action:'add',filename:'新增.pdf',contentType:'application/pdf',bytes},m);bytes.fill(9);
      expect(writes(f)).toHaveLength(0);
      const a=await commit(f,plan,m);if(a.kind!=='saved')throw Error('add not verified');
      const added=a.draft.content.attachments.at(-1)!;
      expect(added).toMatchObject({filename:'新增.pdf',size:5,sha256:wanted});expect(a.draft.content.attachments[0]).toEqual(pin);
      expect(a.draft.attachmentRevision).toBe(2);expect(a.draft.content.body).toBe(original.body);expect(a.draft.content.bcc).toEqual(bcc);
      expect(JSON.stringify(a.proof)).not.toMatch(/新增|external\.test|Body|application\/pdf/);expect(a.proof.issuedSchema).toBe(schema);
      await expect(commit(f,plan,m)).rejects.toMatchObject({code:'WEB_TYPED_DRAFT_REQUIRED'});f.store.dismiss(a.proof);
      const r=await commit(f,await edit(f,{action:'rename',attachmentId:added.id,filename:'Renamed.pdf'},m),m);
      if(r.kind!=='saved')throw Error('rename not verified');expect(r.draft.content.attachments).toEqual([pin,{...added,filename:'Renamed.pdf'}]);expect(r.draft.attachmentRevision).toBe(3);f.store.dismiss(r.proof);
      const d=await commit(f,await edit(f,{action:'remove',attachmentId:pin.id},m),m);
      if(d.kind!=='saved')throw Error('remove not verified');expect(d.draft.content.attachments).toEqual([{...added,filename:'Renamed.pdf'}]);expect(d.draft.attachmentRevision).toBe(4);
      expect(d.draft.content.body).toBe(original.body);expect(d.draft.content.bcc).toEqual(bcc);f.store.dismiss(d.proof);expect(writes(f)).toHaveLength(3);
    }
  });
  test('invalid names/types/size, stale saved source, unready rows, duplicate/no-op change and wrong scope never write',async()=>{
    for(const change of [{action:'add',filename:'../unsafe',contentType:'text/plain',bytes:new Uint8Array(1)},{action:'add',filename:'a',contentType:'text/plain; charset=utf-8',bytes:new Uint8Array(1)},{action:'add',filename:'a',contentType:'text/plain',bytes:new Uint8Array(8*1024*1024+1)},{action:'rename',filename:pin.filename,attachmentId:pin.id},{action:'remove',attachmentId:'unknown'}] as WebReadyFileChange[]){
      const f=fixture();await expect(edit(f,change)).rejects.toMatchObject({code:'WEB_TYPED_DRAFT_REQUIRED'});expect(writes(f)).toHaveLength(0);
    }
    for(const drift of [(i:ComposeInput)=>({...i,body:'Changed'}),(i:ComposeInput)=>({...i,bcc:[]}),(i:ComposeInput)=>({...i,attachments:[file,file2]}),(i:ComposeInput)=>({...i,attachmentRevision:2}),(i:ComposeInput)=>({...i,bodyRevision:'new-object'})]){
      const f=fixture(),expected=await observe(f);f.replace(drift);
      await expect(prepareWebReadyFileChange(mode56,expected,{action:'remove',attachmentId:pin.id},directory,f.api)).rejects.toMatchObject({code:'WEB_TYPED_DRAFT_REQUIRED'});expect(writes(f)).toHaveLength(0);
    }
    const blocked=fixture(),expectedBlocked=await observe(blocked);blocked.replace(i=>({...i,attachments:[{...file,state:'failed' as const}]}));
    await expect(prepareWebReadyFileChange(mode56,expectedBlocked,{action:'remove',attachmentId:pin.id},directory,blocked.api)).rejects.toBeInstanceOf(WebIncompleteDraftFiles);
    expect(writes(blocked)).toHaveLength(0);
    const f=fixture(),expected=await observe(f);await expect(prepareWebReadyFileChange({...mode56,ownerUserId:'foreign'},expected,{action:'remove',attachmentId:pin.id},directory,f.api)).rejects.toMatchObject({code:'WEB_TYPED_DRAFT_REQUIRED'});
    expect(writes(f)).toHaveLength(0);expect(f.store.list('owner')).toEqual([]);
  });
  test('ACK loss retains only exact digest proof; GET-only recovery pins schema, recipient/content/lineage/body revision and receipt ID',async()=>{
    for(const action of ['add','rename','remove'] as const){
      const f=fixture(),change:WebReadyFileChange=action==='add'?{action,filename:'a.txt',contentType:'text/plain',bytes:new Uint8Array([2,3])}:action==='rename'?{action,attachmentId:pin.id,filename:'new.txt'}:{action,attachmentId:pin.id};
      const plan=await edit(f,change);f.lose();const u=await commit(f,plan);expect(u.kind).toBe('lookup-only');expect(writes(f)).toHaveLength(1);
      const proof=f.store.list('owner')[0];expect(String(proof.kind)).toBe('file-'+action);expect(()=>f.store.dismiss(proof)).toThrow();
      const before=f.calls.length;expect((await lookupWebTypedDraft(mode,proof,directory,f.api)).kind).toBe('lookup-only');expect(f.calls).toHaveLength(before);
      await expect(commit(f,plan)).rejects.toMatchObject({code:'WEB_TYPED_DRAFT_REQUIRED'});
      f.transform((path,d)=>path.startsWith(root+'/attachments?')?{operation:{...(d.operation as object),attachmentId:'abcdefab-1234-4abc-8abc-123456789ab9'}}:d);
      expect((await lookupWebTypedDraft(mode56,proof,directory,f.api)).kind).toBe('lookup-only');
      f.transform((_path,d)=>d);f.lineage('forward');expect((await lookupWebTypedDraft(mode56,proof,directory,f.api)).kind).toBe('lookup-only');
      f.lineage('manual');f.replace(i=>({...i,bcc:[]}));expect((await lookupWebTypedDraft(mode56,proof,directory,f.api)).kind).toBe('lookup-only');
      f.replace(i=>({...i,bcc}));const r=await lookupWebTypedDraft(mode56,proof,directory,f.api);
      if(r.kind!=='saved')throw Error('receipt not recovered');f.store.dismiss(r.proof);expect(f.store.list('owner')).toEqual([]);expect(writes(f)).toHaveLength(1);
    }
  });
});


test('incomplete recovery signal requires exact current active receipt and safe summaries; no malformed or foreign fallback',async()=>{
  for(const state of ['failed','uploading'] as const){
    const f=fixture({...original,attachments:[{...file,state,sha256:null}]});
    await expect(readWebTypedDraft(mode56,draft,directory,f.api)).rejects.toBeInstanceOf(WebIncompleteDraftFiles);
    expect(f.calls.map(c=>c.path)).toEqual(['/api/workspace/drafts/'+draft+'?active=1']);
  }
  for(const transform of [(d:Record<string,unknown>)=>({...d,receipt:{...d.receipt as object,ownerUserId:'foreign'}}),
    (d:Record<string,unknown>)=>({...d,attachments:[{...file,state:'failed',filename:'../bad.txt'}]}),
    (d:Record<string,unknown>)=>({...d,message:{...d.message as object,bccAddresses:'invalid'}}),
    (d:Record<string,unknown>)=>({...d,attachments:[{...file,state:'failed'}, {...file,state:'failed'}]}),
    ...Object.entries({entityKind:'message',fromName:'invalid\nname',toEmail:'other@example.test',toName:null,preview:[],read:0,starred:'false',labels:[null],deliveryStatus:'sent',hasAttachments:false,subject:'bad\nsubject'}).map(([key,value])=>(d:Record<string,unknown>)=>({...d,message:{...d.message as object,[key]:value}}))]){
    const f=fixture({...original,attachments:[{...file,state:'failed'}]});f.transform((path,d)=>path.endsWith('?active=1')?transform(d):d);
    await expect(readWebTypedDraft(mode56,draft,directory,f.api)).rejects.toMatchObject({code:'WEB_TYPED_DRAFT_REQUIRED'});
    expect(f.calls.map(c=>c.path)).toEqual(['/api/workspace/drafts/'+draft+'?active=1']);
  }
  const ready=fixture();ready.transform((path,d)=>path===root+'/selection'?{...d,attachments:[{...pin,sha256:'0'.repeat(64)}]}:d);
  await expect(readWebTypedDraft(mode56,draft,directory,ready.api)).rejects.toMatchObject({code:'WEB_TYPED_DRAFT_REQUIRED'});
  expect(ready.calls.map(c=>c.path)).toEqual(['/api/workspace/drafts/'+draft+'?active=1',root+'/selection']);
});
