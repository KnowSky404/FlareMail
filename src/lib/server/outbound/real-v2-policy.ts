import type { CloudflareEnv } from '$lib/server/cloudflare';
import { isValidResendWebhookSecret,sameResendWebhookSecret } from '$lib/server/resend-webhook';

const absent=(value:unknown)=>value===undefined||value==='';
const disabled=(value:unknown)=>value===undefined||value==='false';
const exact=(expression:RegExp,value:unknown):value is string=>typeof value==='string'&&expression.exec(value)?.[0]===value;
function base(env:CloudflareEnv,owner:string,synthetic:boolean) {
  return exact(/^[A-Za-z0-9:._-]{1,128}$/u,owner)&&!/^email:/iu.test(owner)&&
    env.REAL_V2_PROVIDER==='resend'&&env.REAL_V2_OWNER_USER_ID===owner&&
    (synthetic?env.APP_ENV==='test'||env.APP_ENV==='development':env.APP_ENV==='production'||env.APP_ENV==='preview')&&
    absent(env.OUTBOUND_PROVIDER)&&absent(env.RESEND_API_BASE_URL)&&
    disabled(env.ALLOW_FAKE_SERVICES)&&disabled(env.DEV_FAKE_SERVICES)&&disabled(env.USE_FAKE_SERVICES)&&
    disabled(env.AUTO_REPLY_ENABLED)&&disabled(env.INBOUND_NOTIFICATION_ENABLED)&&!!env.DB;
}

/** Keep signed delivery receipt available when dispatch is disabled. Only a
 * dedicated, canonical Svix signing key, never the old webhook key, is valid. */
export function realV2WebhookPolicy(env:CloudflareEnv,owner:string,synthetic=false):string|null {
  const secret=env.REAL_V2_RESEND_WEBHOOK_SECRET;
  if(!base(env,owner,synthetic)||env.REAL_V2_WEBHOOK_ENABLED!=='true'||
    (env.REAL_V2_ENABLED!=='true'&&!disabled(env.REAL_V2_ENABLED))||
    !exact(/^whsec_[A-Za-z0-9+/]{22,172}={0,2}$/u,secret)||secret.length>180)return null;
  try {
    const encoded=secret.slice(6),decoded=atob(encoded),canonical=btoa(decoded);
    if(decoded.length<16||decoded.length>128||(canonical!==encoded&&canonical.replace(/=+$/u,'')!==encoded))return null;
  } catch {return null;}
  const legacy=env.RESEND_WEBHOOK_SECRET;
  if(!absent(legacy)&&(typeof legacy!=='string'||!isValidResendWebhookSecret(legacy)||sameResendWebhookSecret(secret,legacy)))return null;
  return secret;
}

/** Actual send requires BOTH separately configured lanes. No endpoint or
 * key selection from requests. Return a frozen snapshot for recheck only. */
export function realV2SubmissionPolicy(env:CloudflareEnv,owner:string,synthetic=false) {
  const apiKey=env.REAL_V2_RESEND_API_KEY,webhookSecret=realV2WebhookPolicy(env,owner,synthetic);
  if(!webhookSecret||env.REAL_V2_ENABLED!=='true'||!env.BUCKET||
    !exact(/^re_[A-Za-z0-9_-]{16,509}$/u,apiKey)||apiKey===env.RESEND_API_KEY)return null;
  return Object.freeze({apiKey,webhookSecret});
}
