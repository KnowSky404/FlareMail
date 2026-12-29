import { createHash } from 'node:crypto';
import type { RequestEvent } from '@sveltejs/kit';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { compositionRow,type CompositionRow } from '$lib/server/db/composition';
import type { CollectionTarget } from '$lib/server/db/collection-detail';
import { commitFailedFileAbandon,type FailedFileAbandon } from '$lib/server/db/draft-files';
import { draftGuardFailed } from '$lib/server/db/drafts';
import type { Actor } from '$lib/server/db/organization';
import { ApiError } from '$lib/server/http/api';
import { expiry,parseComposition,unknown } from './composition';
import { conflict,digest,exact,identities,invalid } from './composition-fields';
import { draftFileMime,draftFileName,fileOperationProof,fileScope } from './draft-files';
import { requireUnreservedDraft } from './draft-reservation';
import { nextDraftTime } from './draft-version';
import { cleanupKeyHasEntityScope } from './r2-cleanup';

const sha=(v:string|Uint8Array)=>createHash('sha256').update(v).digest('hex');
const whole=(re:RegExp,v:unknown):v is string=>typeof v==='string'&&re.exec(v)?.[0]===v;
const safeId=(v:unknown):v is string=>whole(/^[A-Za-z0-9:._-]{1,128}$/u,v)&&v!=='.'&&v!=='..'&&!/^email:/iu.test(v);
const time=(v:unknown):v is string=>typeof v==='string'&&Number.isFinite(Date.parse(v));
const count=(v:unknown):v is number=>Number.isSafeInteger(v)&&Number(v)>=0;

async function recoverySchema(db:D1Database){
  const row=await db.prepare("SELECT schema_version FROM workspace_schema_metadata WHERE schema_name='flaremail'").first<{schema_version:number}>();
  if(!row||![53,54,55,56].includes(row.schema_version))throw new ApiError(503,'COMPOSITION_UNAVAILABLE','当前版本不支持未完成附件恢复。',undefined,undefined,false);
  return row.schema_version;
}
export async function failedFileRecoveryScope(event:RequestEvent){
  const scope=await fileScope(event);
  await recoverySchema(scope.env.DB);
  return scope;
}

type RecoveryFile={id:string;filename:string;mime:string;size:number;key:string;sha256:string|null;state:'ready'|'failed'|'uploading';inline:0;cid:null;disposition:'attachment';retiring:string|null;shared:0;created:string;updated:string};
function filesFor(row:CompositionRow):RecoveryFile[]{
  let files:unknown;
  try{files=JSON.parse(row.files);}catch{conflict();}
  if(!Array.isArray(files)||files.length>10)conflict();
  const seen=new Set<string>();
  for(const f of files){
    if(!exact(f,['id','filename','size','mime','key','sha256','state','inline','cid','disposition','created','updated','retiring','shared'])||
      !safeId(f.id)||seen.has(f.id)||!draftFileName(f.filename)||!draftFileMime(f.mime)||!count(f.size)||f.size>8*1024*1024||
      typeof f.key!=='string'||!f.key.startsWith('outbound/v1/')||!cleanupKeyHasEntityScope(f.key,row.id,f.id)||
      !(f.sha256===null||digest(f.sha256))||typeof f.state!=='string'||!['ready','failed','uploading'].includes(f.state)||
      f.inline!==0||f.cid!==null||f.disposition!=='attachment'||f.shared!==0||!time(f.created)||!time(f.updated)||
      !(f.retiring===null||time(f.retiring))||(f.state==='ready'&&(!digest(f.sha256)||f.retiring!==null)))conflict();
    seen.add(f.id);
  }
  return files as RecoveryFile[];
}

/** Metadata proof exclusively for cancelling a definitely failed row. It
 * cannot be used as a normal composition/real-send selection, and does not
 * claim that the ready files exist in R2. No body, hidden roles, storage keys,
 * checksums or session values are returned to the client. */
async function recovery(env:CloudflareEnv,a:Actor,t:CollectionTarget,schemaVersion:number){
  if(t.entityKind!=='draft'||t.folder!=='drafts'||!safeId(t.id)||!safeId(t.addressId)||!safeId(t.domainId))invalid();
  await requireUnreservedDraft(env.DB,a.userId,t.id);
  const row=await compositionRow(env.DB,a,t);
  if(!row||row.id!==t.id||!count(row.attachmentRevision)||row.attachmentRevision>=Number.MAX_SAFE_INTEGER||!time(row.updatedAt)||
    !(row.bodyId===null||safeId(row.bodyId)))conflict();
  identities(row);
  if(await env.DB.prepare("SELECT 1 FROM workspace_attachments WHERE message_id=? AND relation_type='draft' AND user_id<>? LIMIT 1")
    .bind(t.id,a.userId).first())conflict();
  const files=filesFor(row);
  const uploading=files.some(f=>f.state==='uploading'),failed=files.filter(f=>f.state==='failed');
  const revision='fr1.'+sha(JSON.stringify(['flaremail-failed-file-recovery-v1',schemaVersion,Object.keys(row).sort().map(k=>row[k as keyof CompositionRow])]));
  if(await recoverySchema(env.DB)!==schemaVersion)conflict();
  return {row,files,failed,uploading,selection:{version:1,ownerUserId:a.userId,target:t,schemaVersion,revision,
    updatedAt:row.updatedAt,bodyRevision:row.bodyId,attachmentRevision:row.attachmentRevision,
    readyCount:files.filter(f=>f.state==='ready').length,failed:uploading?[]:failed.map(f=>({id:f.id,filename:f.filename,contentType:f.mime,size:f.size})),
    status:uploading?'uploading':failed.length?'failed':'clear'} as const};
}
export async function selectFailedFileRecovery(env:CloudflareEnv,a:Actor,bytes:Uint8Array){
  const schema=await recoverySchema(env.DB),{t}=parseComposition(a,bytes,[]);
  return (await recovery(env,a,t,schema)).selection;
}

export async function abandonFailedFile(env:CloudflareEnv,a:Actor,bytes:Uint8Array){
  const schema=await recoverySchema(env.DB);
  const {input,t}=parseComposition(a,bytes,['schemaVersion','revision','expectedUpdatedAt','bodyRevision','attachmentRevision','attachmentId','operationId','confirm']);
  if(t.entityKind!=='draft'||t.folder!=='drafts'||!safeId(t.id)||!safeId(t.addressId)||!safeId(t.domainId)||
    input.schemaVersion!==schema||!whole(/^fr1\.[a-f0-9]{64}$/u,input.revision)||!time(input.expectedUpdatedAt)||
    !(input.bodyRevision===null||safeId(input.bodyRevision))||!count(input.attachmentRevision)||input.attachmentRevision>=Number.MAX_SAFE_INTEGER||
    !safeId(input.attachmentId)||typeof input.operationId!=='string'||input.operationId.length!==47||input.confirm!==true)invalid();
  const operationId=input.operationId,requestSha256=sha(bytes),expiresAt=expiry(operationId);
  const checked=(receipt:Awaited<ReturnType<typeof fileOperationProof>>)=>{
    if(receipt&&(receipt.action!=='remove'||receipt.attachmentId!==input.attachmentId||receipt.id!==t.id||
      receipt.attachmentRevision!==Number(input.attachmentRevision)+1||receipt.bodyRevision!==input.bodyRevision||
      !time(receipt.updatedAt)||Date.parse(receipt.updatedAt)<=Date.parse(input.expectedUpdatedAt as string)||receipt.expiresAt!==expiresAt))conflict();
    return receipt;
  };
  const lookup=async()=>checked(await fileOperationProof(env.DB,a,t.id,operationId,requestSha256,true));
  const prior=await lookup();
  if(prior)return prior;
  try{
    const {row,files,failed,uploading,selection}=await recovery(env,a,t,schema);
    const selected=failed.find(f=>f.id===input.attachmentId);
    // Even a definitely failed sibling cannot be cancelled while another
    // upload is active: incrementing the generation might disrupt it.
    if(uploading||!selected||selection.revision!==input.revision||row.updatedAt!==input.expectedUpdatedAt||
      row.bodyId!==input.bodyRevision||row.attachmentRevision!==input.attachmentRevision)conflict();
    const latest=[row.updatedAt,...files.flatMap(f=>[f.created,f.updated])].sort((x,y)=>Date.parse(y)-Date.parse(x))[0]!;
    const stamp=nextDraftTime(latest),cleanup=new Date(Math.max(Date.now(),Date.parse(stamp))+86400000).toISOString();
    const edit:FailedFileAbandon={action:'remove',id:selected.id,key:selected.key,filename:selected.filename,contentType:selected.mime,
      size:selected.size,sha256:selected.sha256,created:selected.created,updated:selected.updated,retiring:selected.retiring,
      operationId,requestSha256,expiresAt,time:stamp,cleanup};
    await commitFailedFileAbandon(env.DB,a,row,edit,schema);
  }catch(error){
    const winner=checked(await fileOperationProof(env.DB,a,t.id,operationId,requestSha256,draftGuardFailed(error)));
    if(winner)return winner;
    if(error instanceof ApiError)throw error;
    if(draftGuardFailed(error))conflict();
    unknown();
  }
  return await lookup()??unknown();
}
