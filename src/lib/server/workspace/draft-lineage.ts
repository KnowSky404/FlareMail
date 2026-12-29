import type { CloudflareEnv } from '$lib/server/cloudflare';
import type { Actor } from '$lib/server/db/organization';
import { durableDraftCreation,hasDraftLineageStorage,scopedDraftLineage } from '$lib/server/db/draft-lineage';
import { ApiError } from '$lib/server/http/api';
import { loadComposition,parseComposition } from './composition';
import { conflict,digest,invalid } from './composition-fields';

const exactDigest=(v:unknown):v is string=>digest(v)&&v.length===64;
const createOperation=/^\d{10}\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
function unavailable():never {throw new ApiError(503,'COMPOSITION_UNAVAILABLE','草稿来源信息暂时不可用。',undefined,undefined,false);}

/** Read-only classifier for a current exact typed draft selection. No body,
 * raw source identity, candidate hash, or hidden recipient is returned. */
export async function classifyDraftLineage(env:CloudflareEnv,a:Actor,bytes:Uint8Array) {
  if(bytes[0]===0xef&&bytes[1]===0xbb&&bytes[2]===0xbf)invalid();
  const {input,t}=parseComposition(a,bytes,['revision']);
  if(t.entityKind!=='draft'||t.folder!=='drafts'||!exactDigest(input.revision))invalid();
  const current=await loadComposition(env,a,t);
  if(current.revision!==input.revision)conflict();
  const marker=await env.DB.prepare("SELECT schema_version FROM workspace_schema_metadata WHERE schema_name='flaremail'").first<{schema_version:number}>().catch(()=>null);
  if(!marker||!Number.isInteger(marker.schema_version)||marker.schema_version<48||marker.schema_version>56)unavailable();
  let kind:'manual'|'reply'|'replyAll'|'forward'|'unknown'='unknown';
  if(marker.schema_version===56){
    if(!await hasDraftLineageStorage(env.DB).catch(()=>false))unavailable();
    const row=await scopedDraftLineage(env.DB,a,t.id).catch(()=>null);
    if(!row)conflict();
    if(row.kind!==null&&!['manual','reply','replyAll','forward'].includes(row.kind))unavailable();
    kind=row.kind??'unknown';
  }
  await current.recheck();
  return {version:1,action:'draft-lineage',ownerUserId:a.userId,target:t,revision:current.revision,kind};
}

/** Existing typed-create v1 receipt expires at 24h. This distinct durable
 * lookup accepts only the exact original operation/request SHA, including
 * after expiry, and returns no stale editor version or recreation authority. */
export async function lookupDraftCreationLineage(db:D1Database,a:Actor,h:Headers) {
  const operationId=h.get('x-composition-operation-id'),sum=h.get('x-composition-request-sha256');
  if(!operationId||createOperation.exec(operationId)?.[0]!==operationId||!exactDigest(sum)||
    Number(operationId.slice(0,10))>Math.floor(Date.now()/1000)+60)invalid();
  if(!await hasDraftLineageStorage(db).catch(()=>false))unavailable();
  let row;
  try{row=await durableDraftCreation(db,a,operationId);}catch{unavailable();}
  if(!row)throw new ApiError(404,'COMPOSITION_UNCONFIRMED','未找到已确认的来源草稿，不代表可以重试创建。',undefined,undefined,false);
  if(row.requestSha256!==sum)conflict();
  return {version:1,action:'draft-lineage-create',outcome:'committed',ownerUserId:a.userId,...row};
}
