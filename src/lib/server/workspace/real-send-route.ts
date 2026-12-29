import type { RequestEvent } from '@sveltejs/kit';
import { hashSessionToken } from '$lib/server/auth/token';
import { validateCsrfOrigin } from '$lib/server/auth/csrf';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { auth,stagedRealActor } from '$lib/server/db/organization';
import { hasStagedRealSendStorage,hasRealSubmissionStorage } from '$lib/server/db/real-send';
import { ApiError,apiSuccess,readJsonBytes,withApiHandler } from '$lib/server/http/api';
import { prepareConfirmedResend } from '$lib/server/outbound/confirmed-resend';
import { realV2SubmissionPolicy } from '$lib/server/outbound/real-v2-policy';
import { hasRealDeliveryEvidenceStorage,lookupRealDeliveryEvidence } from '$lib/server/db/real-send-delivery';
import type { OutboundFetch } from '$lib/server/outbound/gateway';
import { getRequestEnv,requireWorkspaceMailboxSession } from '$lib/server/workspace-api';
import { invalid } from './composition-fields';
import { dispatchStagedRealSend,lookupStagedRealSend,preflightStagedRealSend } from './real-send';

const unavailable=()=>new ApiError(503,'REAL_SEND_UNAVAILABLE','当前真实发送未启用或暂不可用。',undefined,undefined,false);
const cancelled=()=>new ApiError(409,'REAL_SEND_CANCELLED','发送操作已取消，未开始新的发送。',undefined,undefined,false);
const unknown=()=>new ApiError(503,'REAL_SEND_UNKNOWN','无法确认发送结果，只能查询原操作。',undefined,undefined,false);
function requireRealV2Config(env:CloudflareEnv,owner:string,synthetic:boolean) {
  const config=realV2SubmissionPolicy(env,owner,synthetic);
  if(!config)throw unavailable();
  return config;
}
const readOnly=(mode:Mode)=>mode==='lookup'||mode==='delivery';

async function scope(event:RequestEvent,mode:Mode) {
  const session=await requireWorkspaceMailboxSession(event);
  const token=event.locals.workspaceSessionToken;
  if(!token)throw new ApiError(401,'AUTHENTICATION_REQUIRED','请先登录工作台。');
  const env=getRequestEnv(event)!;
  if(event.request.headers.has('idempotency-key'))invalid();
  if(!readOnly(mode)) {
    if(event.url.search||event.request.headers.has('x-composition-operation-id')||event.request.headers.has('x-composition-request-sha256'))invalid();
    if(!validateCsrfOrigin(event.request).ok)throw new ApiError(403,'CSRF_ORIGIN_REJECTED','请求来源验证失败。');
    if(event.request.signal.aborted)throw cancelled();
  }
  // A current authenticated Owner is checked against the exact live DB token,
  // not just the previously resolved request context. No provider access here.
  const a={...session,tokenHash:await hashSessionToken(token)};
  if(!await hasStagedRealSendStorage(env.DB).catch(()=>false))throw unavailable();
  // New dispatch requires complete schema56 plus immutable typed lineage.
  // Historical receipt lookup remains separate; 55/56 signed evidence has
  // its own marker-specific storage gate and never enables sending.
  if(mode==='delivery'&&!await hasRealDeliveryEvidenceStorage(env.DB).catch(()=>false))throw unavailable();
  if(!readOnly(mode)&&!await hasRealSubmissionStorage(env.DB).catch(()=>false))throw unavailable();
  if(!await env.DB.prepare(`${stagedRealActor} SELECT 1 FROM actor`).bind(...auth(a)).first().catch(()=>null))
    throw new ApiError(401,'AUTHENTICATION_REQUIRED','请先登录工作台。');
  return {env,a};
}

function nonRetryable(error:unknown,confirm:boolean):never {
  if(error instanceof ApiError) {
    if(error.status>=500&&error.retryable)throw new ApiError(error.status,error.code,error.message,undefined,undefined,false);
    throw error;
  }
  // An unclassified failure after entering confirm may hide a durable intent.
  // Never expose provider content or a retry suggestion.
  throw confirm?unknown():unavailable();
}

type Mode='capability'|'preflight'|'confirm'|'lookup'|'delivery';
/** Production exports omit injected transport; tests instantiate the identical
 * handlers with an isolated synthetic fetch and a test-only environment. */
export function realSendHandler(mode:Mode,syntheticFetch?:OutboundFetch) {
  return withApiHandler(async event=>{
    try {
      const {env,a}=await scope(event,mode);
      if(readOnly(mode)){
        const operation=await lookupStagedRealSend(env,a,event.url.searchParams,event.request.headers);
        if(mode==='lookup')return apiSuccess(event,{operation});
        const found=await lookupRealDeliveryEvidence(env.DB,a,operation.operationId,operation.id,operation.requestSha256);
        if(!found)throw unavailable();
        return apiSuccess(event,{version:2,action:'real-send-delivery',simulation:false,ownerUserId:operation.ownerUserId,id:operation.id,
          operationId:operation.operationId,requestSha256:operation.requestSha256,evidence:found.evidence});
      }
      const signal=event.request.signal;
      const config=requireRealV2Config(env,a.userId,!!syntheticFetch);
      const check=()=>{
        if(signal.aborted)throw cancelled();
        const current=requireRealV2Config(env,a.userId,!!syntheticFetch);
        if(current.apiKey!==config.apiKey||current.webhookSecret!==config.webhookSecret)throw unavailable();
      };
      check();
      if(mode==='capability')return apiSuccess(event,{version:2,action:'real-send',simulation:false,available:true});
      const contentType=event.request.headers.get('content-type')??'';
      if(!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/iu.test(contentType))
        throw new ApiError(415,'UNSUPPORTED_MEDIA_TYPE','请求正文必须使用 JSON。');
      if(event.request.headers.has('content-encoding'))invalid();
      const bytes=await readJsonBytes(event,{maxBytes:32768});
      const declared=event.request.headers.get('content-length');
      if(declared!==null&&Number(declared)!==bytes.length)invalid();
      check();
      if(mode==='preflight') {
        const preview=await preflightStagedRealSend(env,a,bytes,prepareConfirmedResend);
        check();
        return apiSuccess(event,{preview});
      }
      // Only the reviewed adapter can use this fixed transport. Config is
      // validated before the irreversible boundary and rechecked by the kernel.
      const fetch:OutboundFetch=syntheticFetch??((input,init)=>globalThis.fetch(input,init));
      const operation=await dispatchStagedRealSend(env,a,bytes,{apiKey:config.apiKey,fetch,signal},check);
      return apiSuccess(event,{operation});
    }catch(error){nonRetryable(error,mode==='confirm');}
  });
}
