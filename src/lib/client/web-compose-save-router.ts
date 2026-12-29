import { ClientApiError } from './api';
import { persistDraft,type MessageResponse } from './workspace-api';
import { commitWebTypedDraft,prepareWebTypedDraft,webTypedDraftStore,withWebDraftMutationLock,type WebTypedDraft,type WebTypedDraftProof,type WebTypedDraftIntent } from './web-typed-draft';
import { validateWebSendMode,type WebSendMode } from './web-real-send';
import type { ComposeInput,ComposeMode,WorkspaceSnapshot } from '$lib/domain/mail';

type Directory=WorkspaceSnapshot['mailIdentityOptions']['addresses'];
type Store=ReturnType<typeof webTypedDraftStore>;
export type ComposeSaveReason='autosave'|'manual'|'close'|'attachment'|'review';
export type RoutedComposeSave={kind:'legacy';result:MessageResponse}|{kind:'typed';draft:WebTypedDraft}|{kind:'explicit-required'};
export class TypedDraftLookupRequired extends Error{
  constructor(readonly proof:WebTypedDraftProof,readonly createdHere=false){super('The original typed draft operation must be checked.');}
}
export class TypedComposeUnavailable extends Error{constructor(){super('This editor requires an explicit supported typed save.');}}
const defaultAPIs={legacy:persistDraft,prepare:prepareWebTypedDraft,commit:commitWebTypedDraft};
export function pendingTypedProof(store:Pick<Store,'list'>,owner:string,id:string|undefined){
  return store.list(owner).find(p=>p.draftId===null||p.draftId===id);
}
export type TypedEditorAttempt={editorId:string;operationId:string;isCurrent:()=>boolean};
/** Never replace another editor's local text merely because both drafts
 * lacked an identifier. Later keystrokes keep their values; only the
 * verified persisted metadata moves forward. */
export function typedRecoveryAction(proof:WebTypedDraftProof,editorId:string|undefined,draftId:string|undefined,kind:ComposeMode,attempt:TypedEditorAttempt|null){
  if(!editorId||!attempt||attempt.editorId!==editorId||attempt.operationId!==proof.operationId||
    !(proof.draftId===draftId||proof.draftId===null&&draftId===undefined&&kind==='new'))return 'preserve' as const;
  return attempt.isCurrent()?'adopt' as const:'merge-metadata' as const;
}

/** With a freshly authenticated mode, preserve historical autosave precisely
 * on legacy schemas. Modern mode can only save after a concrete editor action.
 * Never infer manual creation from null thread or absent draft ID. */
export async function routeWebComposeSave(mode:WebSendMode,kind:ComposeMode,input:ComposeInput,reason:ComposeSaveReason,addresses:readonly Directory[number][],store:Store,current:()=>boolean,apis=defaultAPIs):Promise<RoutedComposeSave>{
  mode=validateWebSendMode(mode);
  const captured=structuredClone(input);
  const check=()=>{if(!current())throw new ClientApiError(409,'WEB_TYPED_DRAFT_REQUIRED','The editor is no longer current.');};
  check();
  const previous=pendingTypedProof(store,mode.ownerUserId,captured.draftId);if(previous)throw new TypedDraftLookupRequired(previous);
  if(mode.mode==='legacy')return withWebDraftMutationLock(mode.ownerUserId,false,async()=>{
    check();
    const pending=pendingTypedProof(store,mode.ownerUserId,captured.draftId);if(pending)throw new TypedDraftLookupRequired(pending);
    const result=await apis.legacy(captured);check();return {kind:'legacy' as const,result};
  });
  if(reason==='autosave')return {kind:'explicit-required'};
  const intent:WebTypedDraftIntent=captured.draftId?'existing-draft':'manual-new';
  if((intent==='manual-new'&&(kind!=='new'||captured.draftId!==undefined))||captured.overwrite||captured.saveAsCopy)throw new TypedComposeUnavailable();
  let prepared;
  try{prepared=await apis.prepare(mode,intent,captured,addresses);}
  catch{check();throw new TypedComposeUnavailable();}
  check();
  if(prepared.kind==='unchanged')return {kind:'typed',draft:prepared.draft};
  try{
    const result=await apis.commit(mode,prepared.plan,store,addresses,undefined,current);
    check();
    if(result.kind!=='saved')throw new TypedDraftLookupRequired(result.proof,true);
    store.dismiss(result.proof);
    return {kind:'typed',draft:result.draft};
  }catch(error){
    // A competing tab or a response/ACK lost after the proof write may not
    // yet have reached the UI's storage event. Re-read the actual storage.
    const unresolved=pendingTypedProof(store,mode.ownerUserId,captured.draftId);
    if(unresolved)throw new TypedDraftLookupRequired(unresolved,unresolved.operationId===prepared.plan.operationId);
    throw error;
  }
}
