import { describe,expect,test } from 'bun:test';
import { createHash } from 'node:crypto';
import { clearClientAuthExpired,isClientAuthExpired } from './auth-session';
import {
  probeWebSendMode,prepareWebRealReview,cancelWebRealReview,confirmWebRealReview,lookupWebRealSend,
  webRealPreviewDigest,webLookupStore,type VisibleWebDraft,type WebRealPreview,type WebLookupProof,type WebRealReceipt,type WebSendMode
} from './web-real-send';
import type { MailAddress } from '$lib/domain/mail/addresses';

const mode={version:1,ownerUserId:'owner',schemaVersion:53,mode:'real-v2'} as const;
const addr=(email:string,name=''):MailAddress=>({name,email});
const file={id:'f1',filename:'附件.txt',contentType:'text/plain',size:3,sha256:'b'.repeat(64)};
const target={entityKind:'draft',id:'draft-1',folder:'drafts',addressId:'a1',domainId:'d1'} as const;
const visible:VisibleWebDraft={ownerUserId:'owner',target,expectedUpdatedAt:'2026-12-29T10:00:00.000Z',bodyRevision:null,
  attachmentRevision:7,from:addr('owner@example.test','Owner'),to:[addr('friend@example.test','友🙂')],
  cc:[addr('copy@example.test')],bcc:[addr('hidden@example.test','Hidden')],replyTo:[],subject:'Synthetic',body:'Hello e\u0301',
  attachments:[file],sourceAuthority:'manual-compose',inReplyTo:null,references:null};
const revision='a'.repeat(64),time='2026-12-29T10:00:01.000Z',providerID='12345678-1234-4abc-8abc-123456789abc';
const sha=(s:string)=>createHash('sha256').update(s).digest('hex');
function independentDigest(p:WebRealPreview,bcc:MailAddress[]){
  const h=createHash('sha256');
  const list=(a:MailAddress[])=>[String(a.length),...a.flatMap(v=>[v.name,v.email])];
  for(const v of ['flaremail-confirmed-real-v2',p.ownerUserId,p.operationId,'draft',p.id,'drafts',p.addressId,p.domainId,
    p.revision,p.identityRevision,p.from.name,p.from.email,...list(p.to),...list(p.cc),...list(bcc),...list(p.replyTo),
    p.subject,p.text,p.messageId,p.inReplyTo,p.references,String(p.attachments.length),
    ...p.attachments.flatMap(f=>[f.id,f.filename,f.contentType,String(f.size),f.sha256]),p.payloadSha256,p.objectPinsSha256]){
    if(v===null)h.update('-:');else h.update(String(Buffer.byteLength(v))+':').update(v);
  }
  return h.digest('hex');
}
function snapshot(d:VisibleWebDraft=visible){
  return {version:1,ownerUserId:d.ownerUserId,target:d.target,revision,subject:d.subject,archivedAt:null,
    from:{...d.from,addressId:d.target.addressId,domainId:d.target.domainId,canSend:true,canReceive:true},options:[],
    to:d.to,cc:d.cc,replyTo:d.replyTo,hasBcc:d.bcc.length>0,body:d.body,updatedAt:d.expectedUpdatedAt,
    bodyRevision:d.bodyRevision,attachmentRevision:d.attachmentRevision,attachments:d.attachments};
}
function preview(operationId:string,d:VisibleWebDraft=visible):WebRealPreview{
  const p:WebRealPreview={version:2,simulation:false,entityKind:'draft',folder:'drafts',ownerUserId:d.ownerUserId,operationId,
    id:d.target.id,addressId:d.target.addressId,domainId:d.target.domainId,revision,identityRevision:'a'.repeat(64),from:d.from,
    to:d.to,cc:d.cc,replyTo:d.replyTo,subject:d.subject.trim(),text:d.body.trim()+'\n\n-- Signature',messageId:'<'+operationId+'@example.test>',
    inReplyTo:d.inReplyTo,references:d.references,attachments:d.attachments,bccCount:d.bcc.length,payloadSha256:'c'.repeat(64),
    objectPinsSha256:'d'.repeat(64),previewSha256:''};
  return {...p,previewSha256:independentDigest(p,d.bcc)};
}
function receipt(p:WebLookupProof,patch:Partial<WebRealReceipt>={}):WebRealReceipt{
  return {version:2,action:'real-send',simulation:false,ownerUserId:p.ownerUserId,entityKind:'draft',folder:'drafts',id:p.draftId,
    messageId:p.draftId,operationId:p.operationId,requestSha256:p.requestSha256,previewSha256:p.previewSha256,outcome:'accepted',
    reservedAt:time,claimedAt:time,draftConsumed:true,handoffObserved:true,observedAt:time,reason:null,remoteStatus:200,
    providerMessageId:providerID,retryAllowed:false,...patch};
}
class MemoryStorage{
  map=new Map<string,string>();
  get length(){return this.map.size;}
  key(i:number){return [...this.map.keys()][i]??null;}
  getItem(k:string){return this.map.get(k)??null;}
  setItem(k:string,v:string){this.map.set(k,v);}
  removeItem(k:string){this.map.delete(k);}
}
function fixture(d=structuredClone(visible)){
  const calls:Array<{path:string;init:RequestInit}>=[],storage=new MemoryStorage(),store=webLookupStore(storage);
  let modeResponse:unknown=mode,capResponse:unknown={version:2,action:'real-send',simulation:false,available:true};
  let selectionResponse:unknown=snapshot(d);
  let previewPatch:(p:WebRealPreview)=>unknown=p=>p;
  let sendResponse:(proof:WebLookupProof)=>unknown=p=>({operation:receipt(p)});
  let lookupResponse:(proof:WebLookupProof)=>unknown=p=>({operation:receipt(p)});
  let beforePost=()=>{};
  const api=async(path:string,init:RequestInit={})=>{
    calls.push({path,init});
    expect(init.redirect).toBe('error');expect(init.credentials).toBe('same-origin');expect(init.cache).toBe('no-store');
    if(path==='/api/workspace/send-mode')return modeResponse;
    if(path==='/api/workspace/composition/v1/selection'){
      expect(JSON.parse(String(init.body))).toEqual({ownerUserId:d.ownerUserId,target:d.target});
      return selectionResponse;
    }
    if(path==='/api/workspace/composition/v2/send/preflight'){
      if(init.method==='GET')return capResponse;
      const cmd=JSON.parse(String(init.body));
      expect(cmd).toMatchObject({to:d.to,cc:d.cc,bcc:d.bcc,revision,target:d.target,expectedUpdatedAt:d.expectedUpdatedAt,
        bodyRevision:d.bodyRevision,attachmentRevision:d.attachmentRevision,attachmentIds:d.attachments.map(f=>f.id)});
      expect(Object.keys(cmd).sort()).toEqual(['ownerUserId','target','operationId','revision','expectedUpdatedAt','bodyRevision',
        'attachmentRevision','attachmentIds','to','cc','bcc'].sort());
      return {preview:previewPatch(preview(cmd.operationId,d))};
    }
    if(path==='/api/workspace/composition/v2/send'&&init.method==='POST'){
      beforePost();const cmd=JSON.parse(String(init.body));
      const proof=store.list(d.ownerUserId).find(p=>p.operationId===cmd.operationId)!;
      expect(proof).toMatchObject({draftId:d.target.id,requestSha256:sha(String(init.body)),previewSha256:cmd.previewSha256});
      expect(cmd.confirm).toBe(true);
      return sendResponse(proof);
    }
    if(path.startsWith('/api/workspace/composition/v2/send?')&&init.method==='GET'){
      const h=new Headers(init.headers),proof=store.list(d.ownerUserId).find(p=>p.operationId===h.get('x-composition-operation-id'))!;
      expect(h.get('x-composition-request-sha256')).toBe(proof.requestSha256);
      expect(new URL(path,'https://fixture.invalid').searchParams.get('id')).toBe(proof.draftId);
      return lookupResponse(proof);
    }
    throw Error('Unexpected path; no legacy route allowed');
  };
  return {d,calls,api,storage,store,prepare:()=>prepareWebRealReview(mode,d,api),mode:(v:unknown)=>{modeResponse=v;},
    capability:(v:unknown)=>{capResponse=v;},select:(v:unknown)=>{selectionResponse=v;},
    preview:(f:(p:WebRealPreview)=>unknown)=>{previewPatch=f;},send:(f:(p:WebLookupProof)=>unknown)=>{sendResponse=f;},
    lookup:(f:(p:WebLookupProof)=>unknown)=>{lookupResponse=f;},beforePost:(f:()=>void)=>{beforePost=f;}};
}

describe('Web real V2 typed client (source-only; no provider or browser network)',()=>{
  test('mode probe is exact, historic schemas select legacy explicitly, unknown errors never imply fallback',async()=>{
    const f=fixture();
    for(let schema=42;schema<=54;schema++){
      const m:WebSendMode={...mode,schemaVersion:schema,mode:schema>=53?'real-v2':'legacy'};
      f.mode(m);expect(await probeWebSendMode(f.api)).toEqual(m);
    }
    for(const m of [{...mode,schemaVersion:55},{...mode,mode:'legacy'},{...mode,other:true},{...mode,ownerUserId:'email:foreign'},null]){
      f.mode(m);await expect(probeWebSendMode(f.api)).rejects.toMatchObject({code:'REAL_SEND_UNAVAILABLE'});
    }
    await expect(probeWebSendMode(async()=>{throw Error('network');})).rejects.toThrow('network');
    expect(f.calls.every(c=>c.path==='/api/workspace/send-mode')).toBe(true);
    f.capability({available:false});f.calls.length=0;
    await expect(f.prepare()).rejects.toMatchObject({code:'REAL_SEND_UNAVAILABLE'});
    expect(f.calls.map(c=>c.path)).toEqual(['/api/workspace/composition/v2/send/preflight']);
  });

  test('independent UTF-8 vector matches the canonical backend contract',async()=>{
    const op='real-v1.12345678-1234-4abc-8def-123456789abc';
    const p={version:2,simulation:false,entityKind:'draft',folder:'drafts',ownerUserId:'owner',operationId:op,id:'d1',
      addressId:'a1',domainId:'zone',revision:'a'.repeat(64),identityRevision:'b'.repeat(64),from:addr('ada@example.test','Ada'),
      to:[addr('to@example.test','李🙂')],cc:[],replyTo:[addr('team@example.test','Team')],subject:'A/B',text:'e\u0301\r\n内容\n\n署名',
      messageId:'<'+op+'@example.test>',inReplyTo:null,references:null,
      attachments:[{id:'f1',filename:'附件.bin',contentType:'application/octet-stream',size:2,sha256:createHash('sha256').update(new Uint8Array([0,255])).digest('hex')}],
      bccCount:1,payloadSha256:'c'.repeat(64),objectPinsSha256:'d'.repeat(64),previewSha256:''} as const;
    expect(await webRealPreviewDigest(p as unknown as WebRealPreview,[addr('hidden@example.test')])).toBe('49822d6c99bfc2eeda2442d915f0a63f1fa0679d0654d44a0dd203ccfa688f4b');
  });

  test('preflight shows exact signed final text, roles and attachment pins; blocks hidden Bcc mismatch and malformed responses',async()=>{
    const f=fixture();
    const review=await f.prepare();
    expect(review.preview.text).toBe(f.d.body+'\n\n-- Signature');expect(review.visibleBcc).toEqual(f.d.bcc);
    expect(review.preview).not.toHaveProperty('bcc');
    expect(Object.isFrozen(review.preview.attachments[0])).toBe(true);
    expect(f.calls.map(c=>[c.path,c.init.method])).toEqual([
      ['/api/workspace/composition/v2/send/preflight','GET'],['/api/workspace/composition/v1/selection','POST'],['/api/workspace/composition/v2/send/preflight','POST']
    ]);
    expect(f.storage.length).toBe(0);cancelWebRealReview(review);
    await expect(confirmWebRealReview(review,f.store,f.api)).rejects.toMatchObject({code:'WEB_REAL_SEND_LOOKUP_REQUIRED'});
    expect(f.calls).toHaveLength(3);
    for(const patch of [{hasBcc:false},{hasBcc:true,bcc:visible.bcc},{updatedAt:'2026-12-29T10:00:01.000Z'},
      {to:[addr('wrong@example.test')]},{attachments:[]},{body:'changed'},{target:{...target,id:'foreign'}}]){
      const g=fixture();g.select({...snapshot(),...patch});
      await expect(g.prepare()).rejects.toMatchObject({code:'WEB_REAL_SEND_REVIEW_REQUIRED'});
      expect(g.calls).toHaveLength(2);expect(g.storage.length).toBe(0);
    }
    for(const patch of [{bcc:visible.bcc},{bccCount:0},{previewSha256:'e'.repeat(64)},{text:'different'},
      {from:addr('wrong@example.test')},{attachmentRevision:7},{attachments:[]},{simulation:true},{revision:'d'.repeat(64)}]){
      const g=fixture();g.preview(v=>({...v,...patch}));
      await expect(g.prepare()).rejects.toMatchObject({code:'WEB_REAL_SEND_REVIEW_REQUIRED'});
      expect(g.calls).toHaveLength(3);expect(g.storage.length).toBe(0);
    }
  });

  test('no rich HTML downgrade, guessed thread, unverified source, stale owner or bad attachment metadata',async()=>{
    for(const patch of [{html:'<p>Rich HTML</p>'},{sourceAuthority:'unverified-source'},
      {inReplyTo:'<p@example.test>',references:'<p@example.test>'},{ownerUserId:'foreign'},
      {attachments:[{...file,sha256:'invalid'}]},{bcc:[...visible.to]},{from:addr('owner@example.test',' Owner ')}]){
      const f=fixture({...visible,...patch} as VisibleWebDraft);
      await expect(f.prepare()).rejects.toThrow();
      expect(f.calls).toHaveLength(0);
    }
    const source=fixture({...visible,sourceAuthority:'verified-source',inReplyTo:'<p@example.test>',references:'<r@example.test> <p@example.test>'});
    expect((await source.prepare()).preview).toMatchObject({inReplyTo:'<p@example.test>',references:'<r@example.test> <p@example.test>'});
  });

  test('verify durable minimal proof before one reviewed POST, then exact GET only after reload',async()=>{
    const f=fixture(),review=await f.prepare();
    f.beforePost(()=>expect(f.storage.length).toBe(1));
    const [first,second]=await Promise.allSettled([confirmWebRealReview(review,f.store,f.api),confirmWebRealReview(review,f.store,f.api)]);
    expect(first.status).toBe('fulfilled');expect(second.status).toBe('rejected');
    if(first.status!=='fulfilled')throw Error('expected result');
    const result=first.value;expect(result.kind).toBe('terminal');
    expect(result).toMatchObject({receipt:{outcome:'accepted',providerMessageId:providerID,retryAllowed:false}});
    expect(f.calls.filter(c=>c.path==='/api/workspace/composition/v2/send')).toHaveLength(1);
    const stored=[...f.storage.map.values()][0];
    expect(JSON.parse(stored)).toEqual(result.proof);
    expect(stored).not.toMatch(/Hidden|hidden@example|Signature|Hello|providerID|附件/);
    const reloaded=webLookupStore(f.storage);
    expect(reloaded.list('owner')).toEqual([result.proof]);expect(reloaded.list('foreign')).toEqual([]);
    const checked=await lookupWebRealSend(result.proof,f.api);expect(checked).toEqual(result);
    expect(f.calls.at(-1)?.init.method).toBe('GET');
    if(checked.kind!=='terminal')throw Error('terminal expected');
    expect(()=>reloaded.dismissTerminal(checked.proof,{...checked.receipt})).toThrow();
    expect(reloaded.list('owner')).toEqual([checked.proof]);
    reloaded.dismissTerminal(checked.proof,checked.receipt);
    expect(reloaded.list('owner')).toEqual([]);
  });

  test('unknown receipt, lost/malformed POST, 404 GET and duplicate proof remain lookup-only; no automatic retry',async()=>{
    for(const fault of ['lost','malformed','unknown','reserved','stopped','rejected'] as const){
      const f=fixture(),review=await f.prepare();
      f.send(p=>{
        if(fault==='lost')throw Error('response lost');
        if(fault==='malformed')return {operation:receipt(p,{requestSha256:'0'.repeat(64)})};
        if(fault==='reserved')return {operation:receipt(p,{outcome:'unknown',messageId:null,claimedAt:null,draftConsumed:false,handoffObserved:false,
          observedAt:null,reason:null,remoteStatus:null,providerMessageId:null})};
        if(fault==='stopped')return {operation:receipt(p,{outcome:'stopped',reason:'configuration',remoteStatus:null,providerMessageId:null})};
        if(fault==='rejected')return {operation:receipt(p,{outcome:'rejected',reason:'invalid_attachment',remoteStatus:422,providerMessageId:null})};
        return {operation:receipt(p,{outcome:'unknown',reason:'provider_response',providerMessageId:null})};
      });
      const result=await confirmWebRealReview(review,f.store,f.api);
      expect(result.kind).toBe(['stopped','rejected'].includes(fault)?'terminal':'lookup-only');
      expect(f.calls.filter(c=>c.path==='/api/workspace/composition/v2/send')).toHaveLength(1);
      expect(f.store.list('owner')).toEqual([result.proof]);
      await expect(confirmWebRealReview(review,f.store,f.api)).rejects.toMatchObject({code:'WEB_REAL_SEND_LOOKUP_REQUIRED'});
      const next=await f.prepare();await expect(confirmWebRealReview(next,f.store,f.api)).rejects.toMatchObject({code:'WEB_REAL_SEND_LOOKUP_REQUIRED'});
      f.lookup(()=>{throw new Error('not found');});
      expect(await lookupWebRealSend(result.proof,f.api)).toEqual({kind:'lookup-only',proof:result.proof});
      expect(f.calls.filter(c=>c.path==='/api/workspace/composition/v2/send')).toHaveLength(1);
      expect(f.store.list('owner')).toEqual([result.proof]);
      expect(()=>f.store.dismissTerminal(result.proof,receipt(result.proof,{outcome:'unknown',reason:'provider_response',providerMessageId:null}))).toThrow();
    }
  });

  test('no POST when browser proof store fails or refuses, and invalid receipt cannot be interpreted as accepted',async()=>{
    for(const store of [{remember:()=>false},{remember:()=>{throw Error('storage disabled');}}]){
      const f=fixture(),review=await f.prepare();
      await expect(confirmWebRealReview(review,store,f.api)).rejects.toThrow();
      expect(f.calls.filter(c=>c.path==='/api/workspace/composition/v2/send')).toHaveLength(0);
    }
    for(const patch of [{providerMessageId:'bad'},{retryAllowed:true},{draftConsumed:false},{observedAt:null},{handoffObserved:false},
      {remoteStatus:500},{reason:'raw provider text'},{messageId:'another'}]){
      const f=fixture(),review=await f.prepare();
      f.send(p=>({operation:{...receipt(p),...patch}}));
      expect(await confirmWebRealReview(review,f.store,f.api)).toMatchObject({kind:'lookup-only'});
      expect(f.storage.length).toBe(1);
    }
  });
  async function browserFetch<T>(responder:(path:string,init:RequestInit)=>Response|Promise<Response>,action:()=>Promise<T>){
    const previousWindow=Object.getOwnPropertyDescriptor(globalThis,'window'),previousFetch=Object.getOwnPropertyDescriptor(globalThis,'fetch');
    const target=Object.assign(new EventTarget(),{location:{href:'https://fixture.invalid/',origin:'https://fixture.invalid'}});
    Object.defineProperty(globalThis,'window',{value:target,configurable:true,writable:true});
    Object.defineProperty(globalThis,'fetch',{value:async(path:unknown,init:RequestInit)=>{
      expect(new Headers(init.headers).get('x-requested-with')).toBe('XMLHttpRequest');
      expect(init.redirect).toBe('error');expect(init.credentials).toBe('same-origin');
      return responder(String(path),init);
    },configurable:true,writable:true});
    clearClientAuthExpired();
    try{return await action();}finally{
      clearClientAuthExpired();
      if(previousWindow)Object.defineProperty(globalThis,'window',previousWindow);else Reflect.deleteProperty(globalThis,'window');
      if(previousFetch)Object.defineProperty(globalThis,'fetch',previousFetch);else Reflect.deleteProperty(globalThis,'fetch');
    }
  }
  const envelope=(data:unknown)=>({ok:true,data,requestId:'fixture-request-id'});
  const jsonResponse=(value:unknown,status=200,headers:HeadersInit={'content-type':'application/json','x-request-id':'fixture-request-id'})=>
    new Response(JSON.stringify(value),{status,headers});
  test('ordinary browser requester accepts only exact bounded HTTP success envelope, never unwrapped fallback',async()=>{
    const valid=await browserFetch(()=>jsonResponse(envelope(mode)),()=>probeWebSendMode());
    expect(valid).toEqual(mode);
    const malformedBodies:unknown[]=[mode,{data:mode,requestId:'fixture-request-id'},
      {ok:'true',data:mode,requestId:'fixture-request-id'},{...envelope(mode),extra:true},
      {ok:false,data:mode,requestId:'fixture-request-id'},{ok:true,data:mode,requestId:''},
      {ok:true,data:mode,requestId:'other-id'},null,{ok:true,data:[],requestId:'fixture-request-id'}];
    for(const body of malformedBodies){
      await browserFetch(()=>jsonResponse(body),async()=>await expect(probeWebSendMode()).rejects.toMatchObject({code:'INVALID_RESPONSE'}));
    }
    for(const response of [
      ()=>new Response('{"ok":false,"ok":true,"data":'+JSON.stringify(mode)+',"requestId":"fixture-request-id"}',{headers:{'content-type':'application/json'}}),
      ()=>new Response('{"ok":true,"data":{"version":1,"ownerUserId":"owner","schemaVersion":53,"mode":"legacy","mode":"real-v2"},"requestId":"fixture-request-id"}',{headers:{'content-type':'application/json'}}),
      ()=>new Response(new Uint8Array([0xef,0xbb,0xbf,123,125]),{headers:{'content-type':'application/json'}}),
      ()=>new Response(new Uint8Array([0xff,0xfe]),{headers:{'content-type':'application/json'}}),
      ()=>new Response('x'.repeat(64*1024+1),{headers:{'content-type':'application/json'}}),
      ()=>jsonResponse(envelope(mode),503),()=>jsonResponse(envelope(mode),200,{'content-type':'text/html'}),
      ()=>jsonResponse(envelope(mode),206,{'content-type':'application/json','content-range':'bytes 0-10/20'})
    ]){
      await browserFetch(response,async()=>await expect(probeWebSendMode()).rejects.toMatchObject({code:'INVALID_RESPONSE'}));
    }
    await browserFetch(()=>jsonResponse({ok:false,error:{code:'AUTHENTICATION_REQUIRED',message:'Login'},requestId:'fixture-request-id'},401),async()=>{
      await expect(probeWebSendMode()).rejects.toMatchObject({code:'AUTH_SESSION_EXPIRED'});
      expect(isClientAuthExpired()).toBe(true);
    });
  });

  test('ordinary browser malformed terminal 200 preserves exact stored proof; only actual wrapped terminal can settle',async()=>{
    for(const variant of ['unwrapped','missing-ok','invalid-ok','extra','valid'] as const){
      const f=fixture(),review=await f.prepare();
      await browserFetch((path,init)=>{
        expect(path).toBe('/api/workspace/composition/v2/send');
        const p=f.store.list('owner')[0],data={operation:receipt(p)};
        expect(p.requestSha256).toBe(sha(String(init.body)));
        const response=variant==='unwrapped'?data:variant==='missing-ok'?{data,requestId:'fixture-request-id'}:
          variant==='invalid-ok'?{...envelope(data),ok:'true'}:variant==='extra'?{...envelope(data),extra:true}:envelope(data);
        return jsonResponse(response);
      },async()=>{
        const result=await confirmWebRealReview(review,f.store);
        expect(result.kind).toBe(variant==='valid'?'terminal':'lookup-only');
        expect(f.store.list('owner')).toEqual([result.proof]);
        if(result.kind==='terminal'){
          f.store.dismissTerminal(result.proof,result.receipt);expect(f.store.list('owner')).toEqual([]);
        }else{
          expect(result.receipt).toBeUndefined();
          expect(()=>f.store.dismissTerminal(result.proof,receipt(result.proof))).toThrow();
          expect(f.store.list('owner')).toEqual([result.proof]);
        }
      });
    }
  });

});
