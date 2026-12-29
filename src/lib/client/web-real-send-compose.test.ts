import { describe,expect,test } from 'bun:test';
import { createDraftMessage,parseAddressList,type ComposeInput,type UserProfile,type WorkspaceSnapshot } from '$lib/domain/mail';
import { prepareWebComposerReview,WebRealComposeUnsupported } from './web-real-send-compose';
import type { WebRealReview,VisibleWebDraft,WebSendMode } from './web-real-send';
import type { WebTypedDraft } from './web-typed-draft';

const mode={version:1,ownerUserId:'owner',schemaVersion:55,mode:'real-v2'} as const;
const mode56={...mode,schemaVersion:56} as const;
const now='2026-12-29T11:00:00.000Z',newer='2026-12-29T11:00:01.000Z';
const profile:UserProfile={name:'Owner',email:'owner@example.test',role:'Owner',company:'',location:'',timezone:'UTC',signature:'',forwardingEnabled:false};
const sender:WorkspaceSnapshot['mailIdentityOptions']['addresses'][number]={id:'a1',domainId:'dom',email:profile.email,displayName:profile.name,lifecycleStatus:'active',sendEnabled:true,isDefaultSender:true,domainEnabled:true,resendStatus:'verified',resendSendingStatus:'enabled',resendCheckedAt:now,resendCheckFailed:false,sendReady:true};
const to=[{name:'Recipient',email:'reader@example.test'}],bcc=[{name:'Hidden',email:'hidden@example.test'}];
const base:ComposeInput={draftId:'d1',expectedUpdatedAt:now,senderAddressId:'a1',to,cc:[],bcc:[],replyTo:[],subject:'Subject',body:'Body',html:'',attachments:[],attachmentRevision:0};
type APIs=NonNullable<Parameters<typeof prepareWebComposerReview>[8]>;
function detail(input:ComposeInput=base,lineage:WebTypedDraft['lineage']='manual'):WebTypedDraft{
  const from={name:profile.name,email:profile.email,addressId:input.senderAddressId!,domainId:'dom',canSend:true,canReceive:true};
  return {ownerUserId:'owner',lineage,target:{entityKind:'draft',folder:'drafts',id:input.draftId!,addressId:input.senderAddressId!,domainId:'dom'},revision:'a'.repeat(64),updatedAt:input.expectedUpdatedAt!,bodyRevision:input.bodyRevision??null,attachmentRevision:input.attachmentRevision??0,options:[from],
    content:{from,to:parseAddressList(input.to??[]),cc:parseAddressList(input.cc??[]),bcc:parseAddressList(input.bcc??[]),replyTo:parseAddressList(input.replyTo??[]),subject:input.subject,body:input.body,inReplyTo:input.inReplyTo??null,references:input.references??null,attachments:[]},
    message:createDraftMessage({...input,id:input.draftId!,from:profile,updatedAt:input.expectedUpdatedAt}),attachments:input.attachments??[]};
}
function fixture(initial=detail()){
  let stored=initial;
  const calls:string[]=[],saved:WebTypedDraft[]=[],reviews:VisibleWebDraft[]=[];
  let valid=true,active=true,failSave=false,failRead=false,mutateSaved=(d:WebTypedDraft)=>d;
  const review={} as WebRealReview;
  const apis:APIs={ensure:async()=>{calls.push('capability');if(!valid)throw Error('closed');},
    read:async (_m,id)=>{calls.push('typed-read');if(failRead)throw Error('lost');expect(id).toBe(stored.message.id);return structuredClone(stored);},
    review:async (_m,d)=>{calls.push('review');reviews.push(d);return review;}};
  const save=async(input:ComposeInput)=>{calls.push('typed-save');stored=mutateSaved(detail({...input,bcc:input.bcc??stored.content.bcc,draftId:input.draftId??'d1',expectedUpdatedAt:newer},stored.lineage));if(failSave)throw Error('ACK lost');return structuredClone(stored);};
  return {calls,saved,reviews,review,apis,run:(input=base,kind:Parameters<typeof prepareWebComposerReview>[1]='draft',m:WebSendMode=mode)=>
    prepareWebComposerReview(m,kind,input,[sender],()=>active,d=>saved.push(d),save,undefined,apis),block:()=>{valid=false;},expire:()=>{active=false;},loseSave:()=>{failSave=true;},loseRead:()=>{failRead=true;},mutate:(f:(d:WebTypedDraft)=>WebTypedDraft)=>{mutateSaved=f;}};
}
describe('Web composer typed saved snapshot',()=>{
  test('unchanged active plain draft verified without writes; canonical body and literal subject preserved',async()=>{
    const original={...base,subject:'未命名草稿',body:'  Exact body  '};
    const f=fixture(detail(original));expect(await f.run(original)).toBe(f.review);expect(f.calls).toEqual(['capability','typed-read','review']);
    expect(f.saved).toHaveLength(0);expect(f.reviews[0]).toMatchObject({ownerUserId:'owner',target:{id:'d1',addressId:'a1',domainId:'dom'},to,body:original.body,subject:original.subject,sourceAuthority:'manual-compose'});
  });
  test('changed exact draft saves once and uses the typed canonical receipt before review',async()=>{
    const f=fixture();await f.run({...base,subject:'New subject',body:'New body'});
    expect(f.calls).toEqual(['capability','typed-read','typed-save','review']);expect(f.saved).toHaveLength(1);
    expect(f.reviews[0]).toMatchObject({expectedUpdatedAt:newer,subject:'New subject',body:'New body'});
  });
  test('manual new compose only uses explicit typed save, not legacy draft mutation',async()=>{
    const f=fixture();await f.run({...base,draftId:undefined,expectedUpdatedAt:undefined},'new',mode56);
    expect(f.calls).toEqual(['capability','typed-save','review']);expect(f.reviews[0].target.id).toBe('d1');
  });
  test('capability closed or stale editor blocks any save or review',async()=>{
    const f=fixture();f.block();await expect(f.run()).rejects.toThrow('closed');expect(f.calls).toEqual(['capability']);
    const g=fixture();g.expire();await expect(g.run()).rejects.toMatchObject({code:'WEB_REAL_SEND_REVIEW_REQUIRED'});expect(g.calls).toEqual([]);
  });
  test('reply/forward/rich HTML/no-ID edit and RFC metadata never downgrade',async()=>{
    for(const [input,kind] of [[base,'reply'],[base,'forward'],[{...base,html:'<b>Rich</b>'},'draft'],[{...base,references:'<x@example.test>'},'draft'],[{...base,draftId:undefined},'draft']] as const){
      const f=fixture();await expect(f.run(input,kind)).rejects.toBeInstanceOf(WebRealComposeUnsupported);expect(f.calls).toEqual([]);
    }
  });
  test('56 unknown, replyAll, forward or reopened reply never called manual based on empty thread',async()=>{
    for(const lineage of ['unknown','replyAll','forward','reply'] as const){
      const f=fixture(detail(base,lineage));await expect(f.run({...base,body:'Change'},'draft',mode56)).rejects.toBeInstanceOf(WebRealComposeUnsupported);expect(f.calls).toEqual(['capability','typed-read']);
    }
  });
  test('56 current source classifier permits reopened Forward or Reply without a local grant, with exact explicit current roles',async()=>{
    for(const [kind,thread] of [['forward',{inReplyTo:null,references:null}],['reply',{inReplyTo:null,references:null}],['reply',{inReplyTo:'<parent@example.test>',references:'<parent@example.test>'}]] as const){
      const original={...base,...thread};
      const f=fixture(detail(original,kind));await f.run(original,kind,mode56);
      expect(f.calls).toEqual(['capability','typed-read','review']);expect(f.reviews[0]).toMatchObject({...thread,sourceAuthority:'verified-source',to});
      const next={...original,to:[{name:'Other',email:'other@example.test'}],cc:[{name:'Copy',email:'copy@example.test'}],bcc,body:'Explicit user-edited source body'};
      const g=fixture(detail(original,kind));await g.run(next,kind,mode56);
      expect(g.calls).toEqual(['capability','typed-read','typed-save','review']);expect(g.reviews[0]).toMatchObject({...thread,to:next.to,cc:next.cc,bcc,body:next.body,sourceAuthority:'verified-source'});
    }
  });
  test('source mode is not sufficient: role edits cannot switch lineage, bypass current revision, hide recipients or invent thread',async()=>{
    for(const kind of ['reply','forward'] as const){
      for(const lineage of ['unknown','replyAll','manual',kind==='reply'?'forward':'reply'] as const){
        const f=fixture(detail(base,lineage));await expect(f.run(base,kind,mode56)).rejects.toBeInstanceOf(WebRealComposeUnsupported);expect(f.calls).toEqual(['capability','typed-read']);
      }
      const missing=fixture(detail(base,kind));await expect(missing.run({...base,to:[]},kind,mode56)).rejects.toBeInstanceOf(WebRealComposeUnsupported);expect(missing.calls).toEqual([]);
      const local=fixture(detail(base,kind));await expect(local.run({...base,draftId:undefined},kind,mode56)).rejects.toBeInstanceOf(WebRealComposeUnsupported);expect(local.calls).toEqual([]);
      const changed=fixture(detail(base,kind));changed.mutate(d=>({...d,lineage:'manual'}));await expect(changed.run({...base,body:'Edited'},kind,mode56)).rejects.toBeInstanceOf(WebRealComposeUnsupported);expect(changed.calls).toEqual(['capability','typed-read','typed-save']);expect(changed.reviews).toEqual([]);
      const hidden=fixture(detail({...base,bcc},kind));await expect(hidden.run({...base,bcc:undefined},kind,mode56)).rejects.toBeInstanceOf(WebRealComposeUnsupported);expect(hidden.calls).toEqual(['capability','typed-read']);
    }
    const mismatched=fixture(detail({...base,inReplyTo:'<parent@example.test>',references:'<parent@example.test>'},'reply'));
    await expect(mismatched.run({...base,inReplyTo:null,references:null},'reply',mode56)).rejects.toMatchObject({code:'WEB_REAL_SEND_REVIEW_REQUIRED'});expect(mismatched.calls).toEqual(['capability','typed-read']);
  });
  test('stale revision, foreign identity, attachment mismatch and invalid recipient block mutations',async()=>{
    for(const input of [{...base,expectedUpdatedAt:newer},{...base,bodyRevision:'body-new'},{...base,attachmentRevision:1}]){
      const f=fixture();await expect(f.run(input)).rejects.toMatchObject({code:'WEB_REAL_SEND_REVIEW_REQUIRED'});expect(f.calls).toEqual(['capability','typed-read']);
    }
    const g=fixture(detail({...base,senderAddressId:'foreign'}));await expect(g.run()).rejects.toMatchObject({code:'WEB_REAL_SEND_REVIEW_REQUIRED'});expect(g.calls).toEqual(['capability','typed-read']);
    const h=fixture();await expect(h.run({...base,to:['invalid recipient']})).rejects.toMatchObject({code:'WEB_REAL_SEND_REVIEW_REQUIRED'});expect(h.calls).toEqual([]);
  });
  test('explicit visible Bcc preserved and reviewed, changed text goes through typed save; omitted hidden Bcc cannot be silently sent',async()=>{
    const original={...base,bcc};
    const f=fixture(detail(original));await f.run({...original,body:'Changed'});expect(f.calls).toEqual(['capability','typed-read','typed-save','review']);expect(f.reviews[0].bcc).toEqual(bcc);
    const g=fixture(detail(original));await g.run(original);expect(g.reviews[0].bcc).toEqual(bcc);expect(g.calls).not.toContain('typed-save');
    const h=fixture(detail(original));await expect(h.run({...original,bcc:undefined})).rejects.toBeInstanceOf(WebRealComposeUnsupported);expect(h.calls).toEqual(['capability','typed-read']);expect(h.reviews).toEqual([]);
  });
  test('lost typed save outcome and mismatched canonical readback never review or repeat',async()=>{
    const f=fixture();f.loseSave();await expect(f.run({...base,body:'Changed'})).rejects.toThrow('ACK lost');expect(f.calls).toEqual(['capability','typed-read','typed-save']);expect(f.saved).toHaveLength(0);
    const g=fixture();g.mutate(d=>({...d,content:{...d.content,body:'Different'}}));await expect(g.run({...base,body:'Changed'})).rejects.toMatchObject({code:'WEB_REAL_SEND_REVIEW_REQUIRED'});expect(g.calls).toEqual(['capability','typed-read','typed-save']);expect(g.saved).toHaveLength(0);
  });
});
