import { describe,expect,test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cancelWebTypedDraft,commitWebTypedDraft,lookupWebTypedDraft,prepareWebTypedDraft,readWebTypedDraft,webTypedDraftStore,type WebTypedDraftProof } from './web-typed-draft';
import { requestWebTypedDraft } from './web-real-send';
import type { ComposeInput,WorkspaceSnapshot } from '$lib/domain/mail';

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
  let lineage='manual',availability='active';
  const api=async(path:string,init?:RequestInit)=>{
    const body=init?.body?JSON.parse(String(init.body)):null;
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
    if(path===root+'/selection')return transform(path,{version:1,ownerUserId:'owner',target:body.target,revision:rev,subject:current.subject,archivedAt:null,from:sender,options:[from,other],to:current.to,cc:current.cc,replyTo:current.replyTo,hasBcc:Array.isArray(current.bcc)&&current.bcc.length>0,body:current.body,updatedAt:current.expectedUpdatedAt,bodyRevision:current.bodyRevision??null,attachmentRevision:current.attachmentRevision??0,attachments:files.map(({id,filename,contentType,size,sha256})=>({id,filename,contentType,size,sha256}))});
    if(init?.method==='POST'&&path===root+'/create'||init?.method==='PATCH'&&path===root){
      const p=store.list('owner').find(p=>p.operationId===body.operationId);expect(p).toBeDefined();expect(p!.requestSha256).toBe(sum(String(init?.body)));
      if(path===root+'/create'){
        current={draftId:draft,expectedUpdatedAt:next,attachmentRevision:0,senderAddressId:body.from.addressId,to:body.to,cc:body.cc,bcc:body.bcc,replyTo:[],subject:body.subject,body:body.body,attachments:[],inReplyTo:null,references:null};
      }else{
        expect(body.expectedUpdatedAt).toBe(current.expectedUpdatedAt);expect(body.bodyRevision).toBe(current.bodyRevision??null);expect(body.attachmentRevision).toBe(current.attachmentRevision);expect(body.attachmentIds).toEqual(files.map(f=>f.id));expect(body.revision).toBe(rev);
        const patch={...body.patch};if('replyToAddressId' in patch){patch.replyTo=patch.replyToAddressId?[{name:other.name,email:other.email}]:[];delete patch.replyToAddressId;}
        current={...current,...patch,expectedUpdatedAt:next};
      }
      receipt={version:1,outcome:'committed',ownerUserId:'owner',entityKind:'draft',folder:'drafts',id:draft,updatedAt:next,bodyRevision:current.bodyRevision??null,attachmentRevision:current.attachmentRevision,operationId:body.operationId,requestSha256:p!.requestSha256,expiresAt:Number(body.operationId.slice(0,10))+86400,...(path===root+'/create'?{action:'create'}:{})};
      current=mutateAfter(current);if(lost)throw Error('response lost');return transform(path,{operation:receipt});
    }
    if(init?.method==='GET'&&(path===root+'/create'||path===root+'?entityKind=draft&folder=drafts&id='+draft)){
      const h=new Headers(init.headers);expect(h.get('x-composition-operation-id')).toBe(receipt?.operationId as string);expect(h.get('x-composition-request-sha256')).toBe(receipt?.requestSha256 as string);
      return transform(path,{operation:receipt});
    }
    throw Error('unexpected');
  };
  const prepare=(input=original,m=mode as typeof mode|typeof mode56)=>prepareWebTypedDraft(m,input.draftId===undefined?'manual-new':'existing-draft',input,directory,api);
  const run=async(input:ComposeInput,m=mode as typeof mode|typeof mode56)=>{const p=await prepare(input,m);if(p.kind!=='planned')throw Error('not planned');return commitWebTypedDraft(m,p.plan,store,directory,api,()=>true,admit);};
  return {storage,store,calls,api,prepare,run,lose:()=>{lost=true;},transform:(f:typeof transform)=>{transform=f;},mutate:(f:typeof mutateAfter)=>{mutateAfter=f;},lineage:(v:string)=>{lineage=v;},availability:(v:string)=>{availability=v;}};
}
const writes=(f:ReturnType<typeof fixture>)=>f.calls.filter(c=>c.method==='PATCH'||c.method==='POST'&&c.path===root+'/create');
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
      [root+'/create','DELETE'],[root+'/create/senders','POST'],[root+'/selection','GET'],[root+'?entityKind=draft&folder=drafts&id=../x','GET'],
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
