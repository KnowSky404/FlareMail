import { describe,expect,test } from 'bun:test';
import { createDraftMessage, type ComposeInput, type UserProfile, type WorkspaceSnapshot } from '$lib/domain/mail';
import { prepareWebComposerReview, WebDraftSaveUncertain, WebRealComposeUnsupported } from './web-real-send-compose';
import type { WebRealReview, VisibleWebDraft, WebSendMode } from './web-real-send';
import type { fetchDraftDetail, persistDraft } from './workspace-api';

const mode={version:1,ownerUserId:'owner',schemaVersion:53,mode:'real-v2'} as const;
const now='2026-12-29T11:00:00.000Z',newer='2026-12-29T11:00:01.000Z';
const profile:UserProfile={name:'Owner',email:'owner@example.test',role:'Owner',company:'',location:'',timezone:'UTC',signature:'',forwardingEnabled:false};
const sender:WorkspaceSnapshot['mailIdentityOptions']['addresses'][number]={id:'a1',domainId:'dom',email:profile.email,displayName:profile.name,lifecycleStatus:'active',sendEnabled:true,isDefaultSender:true,domainEnabled:true,resendStatus:'verified',resendSendingStatus:'enabled',resendCheckedAt:now,resendCheckFailed:false,sendReady:true};
const to=[{name:'Recipient',email:'reader@example.test'}],bcc=[{name:'Hidden',email:'hidden@example.test'}];
const base:ComposeInput={draftId:'d1',expectedUpdatedAt:now,senderAddressId:'a1',to,cc:[],bcc:[],subject:'Subject',body:'Body',html:'',attachments:[],attachmentRevision:0};
type Detail=Awaited<ReturnType<typeof fetchDraftDetail>>;
type APIs=NonNullable<Parameters<typeof prepareWebComposerReview>[6]>;
function detail(input:ComposeInput=base):Detail{
  return {message:createDraftMessage({...input,id:input.draftId!,from:profile,updatedAt:input.expectedUpdatedAt}),bodyRevision:input.bodyRevision??null,attachmentRevision:input.attachmentRevision??0,attachments:input.attachments??[]};
}
function fixture(initial=detail()){
  let stored=initial;
  const calls:string[]=[],saved:Detail[]=[],reviews:VisibleWebDraft[]=[];
  let valid=true,active=true,failSave=false,failDetail=false,mutateSaved=(d:Detail)=>d;
  const review={} as WebRealReview;
  const apis:APIs={ensure:async()=>{calls.push('capability');if(!valid)throw Error('closed');},
    detail:async id=>{calls.push('detail');if(failDetail)throw Error('lost');expect(id).toBe(stored.message.id);return structuredClone(stored);},
    verify:async (_m,d)=>{calls.push('selection');expect(d.ownerUserId).toBe('owner');expect(d.target.id).toBe(stored.message.id);},
    save:async input=>{calls.push('save');stored=mutateSaved(detail({...input,draftId:input.draftId??'d1',expectedUpdatedAt:newer}));if(failSave)throw Error('ACK lost');return {...stored} as Awaited<ReturnType<typeof persistDraft>>;},
    review:async (_m,d)=>{calls.push('review');reviews.push(d);return review;}};
  return {calls,saved,reviews,review,apis,run:(input=base,kind:Parameters<typeof prepareWebComposerReview>[1]='draft',m:WebSendMode=mode)=>
    prepareWebComposerReview(m,kind,input,[sender],()=>active,d=>saved.push(d),apis),block:()=>{valid=false;},expire:()=>{active=false;},loseSave:()=>{failSave=true;},loseDetail:()=>{failDetail=true;},mutate:(f:(d:Detail)=>Detail)=>{mutateSaved=f;}};
}

describe('Web composer preparatory saved snapshot',()=>{
  test('unchanged active plain draft is verified with no writes',async()=>{
    const f=fixture();expect(await f.run()).toBe(f.review);expect(f.calls).toEqual(['capability','detail','selection','review']);
    expect(f.saved).toHaveLength(0);expect(f.reviews[0]).toMatchObject({ownerUserId:'owner',target:{id:'d1',addressId:'a1',domainId:'dom'},to,body:'Body',sourceAuthority:'manual-compose'});
  });
  test('changed exact draft saves once and reads the canonical saved revision before review',async()=>{
    const f=fixture();await f.run({...base,subject:'New subject',body:'New body'});
    expect(f.calls).toEqual(['capability','detail','selection','save','detail','selection','review']);expect(f.saved).toHaveLength(1);
    expect(f.reviews[0]).toMatchObject({expectedUpdatedAt:newer,subject:'New subject',body:'New body'});
  });
  test('manual new compose uses only a draft save, then reads back',async()=>{
    const f=fixture();await f.run({...base,draftId:undefined,expectedUpdatedAt:undefined},'new');
    expect(f.calls).toEqual(['capability','save','detail','selection','review']);expect(f.reviews[0].target.id).toBe('d1');
  });
  test('capability closed and stale scope block any save or review',async()=>{
    const f=fixture();f.block();await expect(f.run()).rejects.toThrow('closed');expect(f.calls).toEqual(['capability']);
    const g=fixture();g.expire();await expect(g.run()).rejects.toMatchObject({code:'WEB_REAL_SEND_REVIEW_REQUIRED'});expect(g.calls).toEqual(['capability']);
  });
  test('reply/forward/rich HTML and RFC metadata do not downgrade or modify saved draft',async()=>{
    for(const [input,kind] of [[base,'reply'],[base,'forward'],[{...base,html:'<b>Rich</b>'},'draft'],[{...base,references:'<x@example.test>'},'draft']] as const){
      const f=fixture();await expect(f.run(input,kind)).rejects.toBeInstanceOf(WebRealComposeUnsupported);expect(f.calls).toEqual([]);
    }
  });
  test('stale revision, foreign identity and attachment mismatch block mutations',async()=>{
    for(const input of [{...base,expectedUpdatedAt:newer},{...base,bodyRevision:'body-new'},{...base,attachmentRevision:1}]){
      const f=fixture();await expect(f.run(input)).rejects.toMatchObject({code:'WEB_REAL_SEND_REVIEW_REQUIRED'});expect(f.calls).toEqual(['capability','detail']);
    }
    const g=fixture(detail({...base,senderAddressId:'foreign'}));await expect(g.run()).rejects.toMatchObject({code:'WEB_REAL_SEND_REVIEW_REQUIRED'});
    expect(g.calls).toEqual(['capability','detail']);
  });
  test('existing visible Bcc is never overwritten from presence-only selection; unchanged Bcc still reviewed',async()=>{
    const original={...base,bcc};
    const f=fixture(detail(original));await expect(f.run({...original,body:'Changed'})).rejects.toBeInstanceOf(WebRealComposeUnsupported);
    expect(f.calls).toEqual(['capability','detail','selection']);
    const g=fixture(detail(original));await g.run(original);expect(g.reviews[0].bcc).toEqual(bcc);expect(g.calls).not.toContain('save');
  });
  test('lost save ACK and post-save mismatched content are uncertain, never preview or repeat',async()=>{
    const f=fixture();f.loseSave();await expect(f.run({...base,body:'Changed'})).rejects.toBeInstanceOf(WebDraftSaveUncertain);
    expect(f.calls).toEqual(['capability','detail','selection','save']);expect(f.saved).toHaveLength(0);
    const g=fixture();g.mutate(d=>({...d,message:{...d.message,body:'Different'}}));
    await expect(g.run({...base,body:'Changed'})).rejects.toBeInstanceOf(WebDraftSaveUncertain);
    expect(g.calls).toEqual(['capability','detail','selection','save','detail']);expect(g.saved).toHaveLength(0);
  });
});
