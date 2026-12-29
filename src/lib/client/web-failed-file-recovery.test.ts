import { describe,expect,test } from 'bun:test';
import { createHash } from 'node:crypto';
import { selectWebFailedFileRecovery,refreshWebFailedFileRecovery,prepareWebFailedFileAbandon,cancelWebFailedFileAbandon,commitWebFailedFileAbandon,lookupWebFailedFileAbandon,
  lookupWebTypedDraft,webTypedDraftStore,type WebFailedFileRecovery,type WebTypedDraftProof } from './web-typed-draft';
import { requestWebTypedDraft,type WebSendMode } from './web-real-send';
import type { MailMessage,WorkspaceSnapshot } from '$lib/domain/mail';

const root='/api/workspace/composition/v1',id='12345678-1234-4abc-8abc-123456789abc',owner='synthetic-owner';
const mode=(schemaVersion=56):WebSendMode=>({version:1,mode:'real-v2',ownerUserId:owner,schemaVersion});
const target={entityKind:'draft',folder:'drafts',id,addressId:'a',domainId:'d'} as const;
const message={entityKind:'draft',folder:'drafts',source:'workspace',id,senderAddressId:'a'} as MailMessage;
const directory=[{id:'a',domainId:'d',email:'owner@native.test',displayName:'Owner',lifecycleStatus:'active',sendEnabled:true,isDefaultSender:true,domainEnabled:true,
  resendStatus:'verified',resendSendingStatus:'enabled',resendCheckedAt:'2026-12-29T01:00:00.000Z',resendCheckFailed:false,sendReady:true}] as const satisfies WorkspaceSnapshot['mailIdentityOptions']['addresses'];
const first={id:'f1',filename:'失败文件.txt',contentType:'text/plain',size:7},second={id:'f2',filename:'other.pdf',contentType:'application/pdf',size:9};
const sha=(v:string)=>createHash('sha256').update(v).digest('hex');
class Store{
  data=new Map<string,string>();get length(){return this.data.size;}key(n:number){return [...this.data.keys()][n]??null;}
  getItem(k:string){return this.data.get(k)??null;}setItem(k:string,v:string){this.data.set(k,v);}removeItem(k:string){this.data.delete(k);}
}
function fixture(schema=56){
  const storage=new Store(),store=webTypedDraftStore(storage),calls:{path:string;method:string}[]=[];
  let files=[first,second],readyCount=1,attachmentRevision=4,updatedAt='2026-12-29T01:00:00.000Z',bodyRevision:string|null='saved-body',lost=false,uploading=false,receipt:Record<string,unknown>|null=null;
  let transform:(path:string,result:Record<string,unknown>)=>unknown=(_p,r)=>r;
  const api=async(path:string,init?:RequestInit)=>{
    const method=init?.method??'GET';calls.push({path,method});
    if(path===root+'/attachments/recovery/selection'){
      expect(method).toBe('POST');expect(JSON.parse(String(init?.body))).toEqual({ownerUserId:owner,target});
      return transform(path,{version:1,ownerUserId:owner,target,schemaVersion:schema,revision:'fr1.'+sha(updatedAt),updatedAt,bodyRevision,attachmentRevision,readyCount,failed:uploading?[]:files,
        status:uploading?'uploading':files.length?'failed':'clear'});
    }
    if(path===root+'/attachments/recovery/abandon'){
      expect(method).toBe('POST');const raw=String(init?.body),c=JSON.parse(raw),p=store.list(owner).find(p=>p.operationId===c.operationId);
      expect(p).toMatchObject({kind:'failed-abandon',issuedSchema:schema,draftId:id,requestSha256:sha(raw),previousUpdatedAt:updatedAt,attachmentRevision});
      expect(Object.keys(c).sort()).toEqual(['ownerUserId','target','schemaVersion','revision','expectedUpdatedAt','bodyRevision','attachmentRevision','attachmentId','operationId','confirm'].sort());
      expect(c).toMatchObject({ownerUserId:owner,target,schemaVersion:schema,revision:'fr1.'+sha(updatedAt),expectedUpdatedAt:updatedAt,bodyRevision,attachmentRevision,confirm:true});
      expect(files.some(f=>f.id===c.attachmentId)).toBe(true);
      files=files.filter(f=>f.id!==c.attachmentId);attachmentRevision++;updatedAt=new Date(Date.parse(updatedAt)+1000).toISOString();
      receipt={version:1,outcome:'committed',ownerUserId:owner,entityKind:'draft',folder:'drafts',id,action:'remove',attachmentId:c.attachmentId,
        updatedAt,bodyRevision,attachmentRevision,operationId:c.operationId,requestSha256:sha(raw),expiresAt:Number(c.operationId.slice(0,10))+86400};
      if(lost)throw Error('response lost');return transform(path,{operation:receipt});
    }
    if(path===root+'/attachments?entityKind=draft&folder=drafts&id='+id){
      expect(method).toBe('GET');const h=new Headers(init?.headers);expect(h.get('x-composition-operation-id')).toBe(receipt?.operationId as string);
      expect(h.get('x-composition-request-sha256')).toBe(receipt?.requestSha256 as string);return transform(path,{operation:receipt});
    }
    throw Error('unexpected route');
  };
  const select=()=>selectWebFailedFileRecovery(mode(schema),message,directory,api);
  const admit=async<T>(lock:string,run:()=>Promise<T>)=>{expect(lock).toBe('flaremail:typed-draft-write:'+owner);return run();};
  const commit=(plan:ReturnType<typeof prepareWebFailedFileAbandon>,current=()=>true)=>commitWebFailedFileAbandon(mode(schema),plan,store,api,current,admit);
  const lookup=(proof:WebTypedDraftProof,m=mode(schema))=>lookupWebFailedFileAbandon(m,proof,api);
  const writes=()=>calls.filter(c=>c.path===root+'/attachments/recovery/abandon').length;
  return {storage,store,calls,api,select,commit,lookup,writes,lose:()=>{lost=true;},upload:()=>{uploading=true;},clear:()=>{files=[];},
    readyCount:(n:number)=>{readyCount=n;},bodyRevision:(v:string|null)=>{bodyRevision=v;},transform:(f:typeof transform)=>{transform=f;}};
}

describe('definitely failed file Web client, metadata only',()=>{
  test('two explicit one-shot abandon operations and minimal proofs, clear never returns a normal draft',async()=>{
    for(const schema of [53,54,55,56]){
      const f=fixture(schema),s=await f.select();expect(s.status).toBe('failed');expect(s.failed).toEqual([first,second]);
      const plan=prepareWebFailedFileAbandon(mode(schema),s,first.id);expect(f.writes()).toBe(0);
      const r=await f.commit(plan);if(r.kind!=='recovered')throw Error('not recovered');
      expect(r.selection.failed).toEqual([second]);expect(r.selection.attachmentRevision).toBe(5);expect(r.selection.readyCount).toBe(1);expect('draft' in r).toBe(false);
      const p=f.store.list(owner)[0];expect(p.kind).toBe('failed-abandon');expect(JSON.stringify(p)).not.toMatch(/失败|other\.pdf|native\.test|saved-body|text\/plain/);
      expect(()=>f.store.dismiss(p)).toThrow();expect(f.store.blocked(owner,id)).toBe(true);
      const calls=f.calls.length;expect((await lookupWebTypedDraft(mode(schema),p,directory,f.api)).kind).toBe('lookup-only');expect(f.calls.length).toBe(calls);
      await expect(f.commit(plan)).rejects.toMatchObject({code:'WEB_TYPED_DRAFT_REQUIRED'});f.store.dismiss(r.proof);
      const next=await f.commit(prepareWebFailedFileAbandon(mode(schema),r.selection,second.id));if(next.kind!=='recovered')throw Error('not recovered');
      expect(next.selection.status).toBe('clear');expect(next.selection.failed).toEqual([]);expect(next.selection.attachmentRevision).toBe(6);
      expect('draft' in next).toBe(false);f.store.dismiss(next.proof);expect(f.store.list(owner)).toEqual([]);expect(f.writes()).toBe(2);
      expect(()=>prepareWebFailedFileAbandon(mode(schema),next.selection,first.id)).toThrow();
    }
  });
  test('selection is exact owner/managed draft and bounded status/list; forged, uploading, unsafe or malformed choice cannot write',async()=>{
    for(const mutate of [
      (v:Record<string,unknown>)=>({...v,ownerUserId:'other'}),(v:Record<string,unknown>)=>({...v,schemaVersion:55}),
      (v:Record<string,unknown>)=>({...v,target:{...target,id:'other'}}),(v:Record<string,unknown>)=>({...v,revision:'fr1.bad'}),
      (v:Record<string,unknown>)=>({...v,readyCount:10}),(v:Record<string,unknown>)=>({...v,failed:[first,first]}),(v:Record<string,unknown>)=>({...v,failed:[{...first,id:'email:wrong'}]}),
      (v:Record<string,unknown>)=>({...v,failed:[{...first,filename:'../secret.txt'}]}),(v:Record<string,unknown>)=>({...v,failed:[{...first,sha256:'a'.repeat(64)}]}),
      (v:Record<string,unknown>)=>({...v,status:'uploading'}),(v:Record<string,unknown>)=>({...v,body:'private'})
    ]){
      const f=fixture();f.transform((_p,r)=>mutate(r));await expect(f.select()).rejects.toMatchObject({code:'WEB_TYPED_DRAFT_REQUIRED'});expect(f.writes()).toBe(0);
    }
    const f=fixture(),s=await f.select();expect(()=>prepareWebFailedFileAbandon(mode(),structuredClone(s),first.id)).toThrow();
    expect(()=>prepareWebFailedFileAbandon(mode(55),s,first.id)).toThrow();
    expect(()=>prepareWebFailedFileAbandon(mode(),s,'other-id')).toThrow();
    expect(()=>selectWebFailedFileRecovery(mode(),{...message,folder:'inbox'},directory,f.api)).toThrow();
    f.upload();const active=await f.select();expect(active.failed).toEqual([]);expect(active.status).toBe('uploading');expect(()=>prepareWebFailedFileAbandon(mode(),active,first.id)).toThrow();
    expect(f.writes()).toBe(0);
  });
  test('lost ACK: original issued schema receipt GET only, exact post-metadata required incl selected ID and body revision, no resend',async()=>{
    const f=fixture(),s=await f.select(),plan=prepareWebFailedFileAbandon(mode(),s,first.id);f.lose();
    const u=await f.commit(plan);expect(u.kind).toBe('lookup-only');const p=f.store.list(owner)[0];expect(f.writes()).toBe(1);
    const calls=f.calls.length;expect((await f.lookup(p,mode(55))).kind).toBe('lookup-only');expect(f.calls.length).toBe(calls);
    await expect(f.commit(plan)).rejects.toMatchObject({code:'WEB_TYPED_DRAFT_REQUIRED'});expect(()=>f.store.dismiss(p)).toThrow();
    f.transform((path,result)=>path.includes('attachments?')?{operation:{...(result.operation as object),attachmentId:'another-id'}}:result);
    expect((await f.lookup(p)).kind).toBe('lookup-only');
    f.transform((_path,result)=>result);f.readyCount(2);expect((await f.lookup(p)).kind).toBe('lookup-only');
    f.readyCount(1);f.bodyRevision('changed-body');expect((await f.lookup(p)).kind).toBe('lookup-only');
    f.bodyRevision('saved-body');f.upload();expect((await f.lookup(p)).kind).toBe('lookup-only');expect(f.writes()).toBe(1);expect(f.store.list(owner)).toHaveLength(1);
    // Fresh fixture proves exact GET settles original proof and nothing else.
    const g=fixture(),selected=await g.select();g.lose();await g.commit(prepareWebFailedFileAbandon(mode(),selected,first.id));
    const original=g.store.list(owner)[0],result=await g.lookup(original);if(result.kind!=='recovered')throw Error('not recovered');
    expect(result.selection.failed).toEqual([second]);g.store.dismiss(result.proof);expect(g.store.list(owner)).toEqual([]);expect(g.writes()).toBe(1);
  });
  test('cancel before admission, exact current callback, shared pending proof and expired receipt never write or settle',async()=>{
    const f=fixture(),s=await f.select(),cancel=prepareWebFailedFileAbandon(mode(),s,first.id);cancelWebFailedFileAbandon(cancel);
    await expect(f.commit(cancel)).rejects.toMatchObject({code:'WEB_TYPED_DRAFT_REQUIRED'});expect(f.writes()).toBe(0);
    const g=fixture(),t=await g.select();await expect(g.commit(prepareWebFailedFileAbandon(mode(),t,first.id),()=>false)).rejects.toMatchObject({code:'WEB_TYPED_DRAFT_REQUIRED'});
    expect(g.writes()).toBe(0);expect(g.store.list(owner)).toEqual([]);
    const k=fixture(),x=await k.select();k.lose();await k.commit(prepareWebFailedFileAbandon(mode(),x,first.id));const p=k.store.list(owner)[0];
    const after=await k.select();await expect(k.commit(prepareWebFailedFileAbandon(mode(),after,second.id))).rejects.toMatchObject({code:'WEB_TYPED_DRAFT_REQUIRED'});
    k.transform((path,r)=>{if(path.includes('attachments?'))throw Error('expired');return r;});expect((await k.lookup(p)).kind).toBe('lookup-only');
    expect(k.writes()).toBe(1);expect(k.store.list(owner)).toHaveLength(1);
  });
  test('explicit refresh only from an independently verified target, never a forged selection or changed schema',async()=>{
    const f=fixture(),s=await f.select(),plan=prepareWebFailedFileAbandon(mode(),s,first.id);cancelWebFailedFileAbandon(plan);
    expect(()=>refreshWebFailedFileRecovery(mode(),structuredClone(s),f.api)).toThrow();
    expect(()=>refreshWebFailedFileRecovery(mode(55),s,f.api)).toThrow();
    const fresh=await refreshWebFailedFileRecovery(mode(),s,f.api);expect(fresh.failed).toEqual([first,second]);expect(f.writes()).toBe(0);
  });
  test('strict request allowlist denies wrong method, media/body and path before fetch',()=>{
    for(const path of [root+'/attachments/recovery/selection',root+'/attachments/recovery/abandon']){
      for(const init of [{method:'GET'},{method:'PUT',body:'{}',headers:{'content-type':'application/json'}},{method:'POST',body:'{}',headers:{'content-type':'text/plain'}},{method:'POST',body:'x'.repeat(8193),headers:{'content-type':'application/json'}}])expect(()=>requestWebTypedDraft(path,init)).toThrow();
      expect(()=>requestWebTypedDraft('https://outside.invalid'+path,{method:'POST',body:'{}',headers:{'content-type':'application/json'}})).toThrow();
    }
  });
});
