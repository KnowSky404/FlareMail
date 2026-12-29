import { describe,expect,test } from 'bun:test';
import { routeWebComposeSave,typedRecoveryAction,TypedComposeUnavailable,TypedDraftLookupRequired,type ComposeSaveReason } from './web-compose-save-router';
import { webTypedDraftStore,type WebTypedDraft,type WebTypedDraftProof,type WebTypedDraftPreparation } from './web-typed-draft';
import type { ComposeInput,ComposeMode } from '$lib/domain/mail';
import type { WebSendMode } from './web-real-send';
import type { MessageResponse } from './workspace-api';

const legacy:WebSendMode={version:1,ownerUserId:'owner',schemaVersion:52,mode:'legacy'};
const modern:WebSendMode={...legacy,schemaVersion:56,mode:'real-v2'};
const input:ComposeInput={senderAddressId:'address',subject:'Title',body:'Body',to:[],cc:[],bcc:[]};
const existing={...input,draftId:'draft1',expectedUpdatedAt:'2026-12-29T11:00:00.000Z'};
const proof:WebTypedDraftProof={version:1,kind:'patch',ownerUserId:'owner',issuedSchema:56,draftId:'draft1',addressId:'address',domainId:'domain',operationId:'1798545600.12345678-1234-4abc-8abc-123456789abc',requestSha256:'a'.repeat(64),expectedDraftSha256:'b'.repeat(64),attachmentRevision:0,previousUpdatedAt:'2026-12-29T11:00:00.000Z'};
class Storage{
  entries=new Map<string,string>();get length(){return this.entries.size;}key(i:number){return [...this.entries.keys()][i]??null;}
  getItem(k:string){return this.entries.get(k)??null;}setItem(k:string,v:string){this.entries.set(k,v);}removeItem(k:string){this.entries.delete(k);}
}
function fixture(){
  const storage=new Storage(),store=webTypedDraftStore(storage),calls:string[]=[];
  const draft={} as WebTypedDraft,legacyResult={} as MessageResponse;
  let active=true,changed=false,lost=false,preflight=false;
  type APIs=NonNullable<Parameters<typeof routeWebComposeSave>[7]>;
  const apis:APIs={
    legacy:async()=>{calls.push('legacy');return legacyResult;},
    prepare:async(_m,intent)=>{calls.push('prepare:'+intent);if(preflight)throw Error('preflight lost');if(changed)return {kind:'planned',plan:{operationId:proof.operationId} as Extract<WebTypedDraftPreparation,{kind:'planned'}>['plan']};return {kind:'unchanged',draft};},
    commit:async()=>{calls.push('typed-commit');if(lost){store.remember(proof);return {kind:'lookup-only',proof};}throw Error('write not expected');}
  };
  return {calls,store,legacyResult,draft,run:(mode:WebSendMode,kind:ComposeMode,data:ComposeInput,reason:ComposeSaveReason)=>routeWebComposeSave(mode,kind,data,reason,[],store,()=>active,apis),
    change:()=>{changed=true;},lose:()=>{lost=true;},preflight:()=>{preflight=true;},expire:()=>{active=false;}};
}
describe('compose save mode routing',()=>{
  test('legacy explicit save/autosave retain the existing API; modern autosave cannot mutate',async()=>{
    for(const reason of ['autosave','manual','close','attachment'] as const){const f=fixture();expect(await f.run(legacy,'new',input,reason)).toEqual({kind:'legacy',result:f.legacyResult});expect(f.calls).toEqual(['legacy']);}
    const f=fixture();expect(await f.run(modern,'new',input,'autosave')).toEqual({kind:'explicit-required'});expect(f.calls).toEqual([]);
    const g=fixture();await expect(g.run({...modern,mode:'legacy'},'new',input,'manual')).rejects.toThrow();expect(g.calls).toEqual([]);
  });
  test('explicit modern new vs existing intent; legacy source without typed draft can never create manual',async()=>{
    const f=fixture();expect(await f.run(modern,'new',input,'manual')).toEqual({kind:'typed',draft:f.draft});expect(f.calls).toEqual(['prepare:manual-new']);
    const g=fixture();expect(await g.run(modern,'reply',existing,'attachment')).toEqual({kind:'typed',draft:g.draft});expect(g.calls).toEqual(['prepare:existing-draft']);
    for(const kind of ['reply','forward','draft'] as const){const h=fixture();await expect(h.run(modern,kind,input,'manual')).rejects.toBeInstanceOf(TypedComposeUnavailable);expect(h.calls).toEqual([]);}
  });
  test('unknown actual typed write leaves durable proof and never invokes legacy or repeats; rollback fresh check stops',async()=>{
    const f=fixture();f.change();f.lose();
    await expect(f.run(modern,'draft',existing,'manual')).rejects.toMatchObject({createdHere:true});
    expect(f.calls).toEqual(['prepare:existing-draft','typed-commit']);expect(f.store.list('owner')).toEqual([proof]);
    for(const m of [legacy,modern])await expect(f.run(m,'draft',existing,'close')).rejects.toBeInstanceOf(TypedDraftLookupRequired);
    expect(f.calls).toEqual(['prepare:existing-draft','typed-commit']);
  });
  test('unknown new create blocks unrelated new draft and same owner draft actions; distinct owner unaffected',async()=>{
    const f=fixture();const p={...proof,kind:'create' as const,draftId:null,previousUpdatedAt:null};expect(f.store.remember(p)).toBe(true);
    await expect(f.run(modern,'new',input,'attachment')).rejects.toBeInstanceOf(TypedDraftLookupRequired);
    await expect(f.run(legacy,'draft',existing,'autosave')).rejects.toBeInstanceOf(TypedDraftLookupRequired);
    expect(f.calls).toEqual([]);
    expect((await f.run({...legacy,ownerUserId:'other'},'new',input,'manual')).kind).toBe('legacy');
  });
  test('recovery never adopts another editor or replaces later keystrokes',()=>{
    const p={...proof,kind:'create' as const,draftId:null,previousUpdatedAt:null};
    const attempt={editorId:'editor',operationId:p.operationId,isCurrent:()=>true};
    expect(typedRecoveryAction(p,'editor',undefined,'new',null)).toBe('preserve');
    expect(typedRecoveryAction(p,'other',undefined,'new',attempt)).toBe('preserve');
    expect(typedRecoveryAction(p,'editor',undefined,'new',{...attempt,operationId:'other'})).toBe('preserve');
    expect(typedRecoveryAction(p,'editor',undefined,'new',attempt)).toBe('adopt');
    expect(typedRecoveryAction(p,'editor',undefined,'new',{...attempt,isCurrent:()=>false})).toBe('merge-metadata');
    expect(typedRecoveryAction(p,'editor',undefined,'forward',attempt)).toBe('preserve');
  });
  test('preparatory failure or expired editor never calls legacy or typed mutation',async()=>{
    const f=fixture();f.preflight();await expect(f.run(modern,'draft',existing,'manual')).rejects.toBeInstanceOf(TypedComposeUnavailable);expect(f.calls).toEqual(['prepare:existing-draft']);
    const g=fixture();g.expire();await expect(g.run(legacy,'new',input,'manual')).rejects.toThrow();expect(g.calls).toEqual([]);
  });
});
