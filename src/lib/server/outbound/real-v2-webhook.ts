import type { RequestEvent } from '@sveltejs/kit';
import { json } from '@sveltejs/kit';
import { createHash } from 'node:crypto';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { isValidMailboxEmail } from '$lib/domain/mail/addresses';
import { appendRealDeliveryEvidence,hasRealDeliveryEvidenceStorage } from '$lib/server/db/real-send-delivery';
import { findWorkspaceOwnerId } from '$lib/server/db/users';
import { ApiError,readJsonBytes } from '$lib/server/http/api';
import { decode } from '$lib/server/workspace/composition-fields';
import { ResendWebhookError,verifyResendWebhook } from '$lib/server/resend-webhook';
import { realV2WebhookPolicy } from './real-v2-policy';

const maxBytes=256*1024;
const match=(p:RegExp,value:unknown):value is string=>typeof value==='string'&&p.exec(value)?.[0]===value;
const record=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const svix=/^msg_[A-Za-z0-9_-]{1,124}$/u;
const strictSignature=/^v1,[A-Za-z0-9+/]{43}=(?: v1,[A-Za-z0-9+/]{43}=){0,7}$/u;
const noStore={'cache-control':'no-store'};
const failure=(status:number,code:string)=>json({ok:false,code},{status,headers:noStore});
const unavailable=()=>failure(503,'REAL_DELIVERY_UNAVAILABLE');
const invalid=()=>failure(400,'INVALID_REAL_DELIVERY_EVENT');
const authFailure=()=>failure(401,'INVALID_REAL_DELIVERY_SIGNATURE');
function timestamp(value:unknown) {
  try {return match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u,value)&&new Date(value).toISOString()===value?value:null;}
  catch{return null;}
}

/** Exact signed recipient event endpoint. Use raw, bounded UTF-8 and verify
 * the provider metadata HMAC before interpreting the strict JSON. Only safe
 * proof coordinates reach D1. Provider retry means retrying this notification,
 * never restarting a mail send or reconstructing a pending intent. */
export async function handleRealV2Webhook(event:RequestEvent) {
  const env=event.platform?.env as CloudflareEnv|undefined;
  const owner=env?.REAL_V2_OWNER_USER_ID;
  if(!env||!owner)return unavailable();
  const secret=realV2WebhookPolicy(env,owner);
  if(!secret)return unavailable();
  if(event.url.search||event.request.headers.has('content-encoding')||event.request.headers.has('content-range')||
    !match(/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/iu,event.request.headers.get('content-type')))return invalid();
  const h=event.request.headers;
  const id=h.get('svix-id'),time=h.get('svix-timestamp'),signature=h.get('svix-signature');
  if(!match(svix,id)||!match(/^[1-9][0-9]{0,11}$/u,time)||!match(strictSignature,signature))return authFailure();
  const now=Math.floor(Date.now()/1000);
  if(Math.abs(now-Number(time))>300)return authFailure();
  let bytes:Uint8Array,body:string;
  try {
    const declared=h.get('content-length');
    if(declared!==null&&!match(/^[1-9][0-9]{0,11}$/u,declared))return invalid();
    bytes=await readJsonBytes(event,{maxBytes});
    if(!bytes.length||(declared!==null&&Number(declared)!==bytes.length)||(bytes[0]===0xef&&bytes[1]===0xbb&&bytes[2]===0xbf))return invalid();
    body=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
  }catch(e){return e instanceof ApiError&&e.status===413?failure(413,'REAL_DELIVERY_BODY_TOO_LARGE'):invalid();}
  try {
    await verifyResendWebhook(body,h,secret,Math.floor(Date.now()/1000));
  }catch(e){return e instanceof ResendWebhookError&&['invalid_json','invalid_payload'].includes(e.code)?invalid():authFailure();}
  let payload:unknown;
  try{payload=decode(body);}catch{return invalid();}
  if(!record(payload)||!Object.hasOwn(payload,'type')||payload.type!=='email.delivered'||!record(payload.data)||
    !Object.hasOwn(payload,'created_at')||!Object.hasOwn(payload.data,'email_id')||!match(uuid,payload.data.email_id)||
    !Object.hasOwn(payload.data,'to')||!Array.isArray(payload.data.to)||payload.data.to.length!==1||
    typeof payload.data.to[0]!=='string'||payload.data.to[0].length>254||!isValidMailboxEmail(payload.data.to[0]))return invalid();
  const eventAt=timestamp(payload.created_at),observedAt=new Date().toISOString();
  if(!eventAt||Date.parse(eventAt)>Date.parse(observedAt)+300000)return invalid();
  // Recheck live owner and same dedicated policy before the exact atomic
  // evidence association. Configuration drift cannot authorize another append.
  try {
    if(await findWorkspaceOwnerId(env.DB)!==owner||!await hasRealDeliveryEvidenceStorage(env.DB)||realV2WebhookPolicy(env,owner)!==secret)return unavailable();
    const result=await appendRealDeliveryEvidence(env.DB,{ownerUserId:owner,providerMessageId:payload.data.email_id,
      svixId:id,eventAt,bodySha256:createHash('sha256').update(bytes).digest('hex'),observedAt});
    if(result==='unmatched')return failure(503,'REAL_DELIVERY_NOT_ASSOCIATED');
    if(result==='conflict')return failure(409,'REAL_DELIVERY_CONFLICT');
    return json({ok:true,result},{headers:noStore});
  }catch{return unavailable();}
}
