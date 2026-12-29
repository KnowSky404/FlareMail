import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { ResendWebhookError, verifyResendWebhook, normalizeResendWebhookEvent } from '$lib/server/resend-webhook';
import { applyResendDeliveryWebhook } from '$lib/server/workspace';
import { DeliveryPersistenceError } from '$lib/server/workspace/delivery';

export const _maxWebhookBodyBytes = 256 * 1024;

export class _WebhookBodyTooLargeError extends Error {
  constructor() {
    super('Webhook body is too large.');
    this.name = 'WebhookBodyTooLargeError';
  }
}

/** Read a webhook body with a byte bound even when Content-Length is absent or false. */
export async function _readBoundedWebhookBody(request: Request, maxBytes = _maxWebhookBodyBytes): Promise<string> {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new _WebhookBodyTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

export function _classifyWebhookProcessingError(error: unknown) {
  if (error instanceof ResendWebhookError) {
    return { status: 400 as const, code: error.code, message: 'Webhook payload is invalid.' };
  }
  if (error instanceof DeliveryPersistenceError) {
    return { status: 503 as const, code: error.code, message: 'Webhook persistence is temporarily unavailable.' };
  }
  const transient = error instanceof Error && /D1|database|SQLITE|storage|temporar|timeout/iu.test(error.message);
  return transient
    ? { status: 503 as const, code: 'WEBHOOK_STORAGE_UNAVAILABLE', message: 'Webhook persistence is temporarily unavailable.' }
    : { status: 500 as const, code: 'WEBHOOK_INTERNAL_ERROR', message: 'Webhook processing failed.' };
}

export const POST: RequestHandler = async (event) => {
  const env = event.platform?.env as CloudflareEnv | undefined;
  const secret = env?.RESEND_WEBHOOK_SECRET?.trim();

  if (!secret) {
    return json(
      {
        ok: false,
        error: '运行时缺少 RESEND_WEBHOOK_SECRET。'
      },
      { status: 503 }
    );
  }

  const declaredLength = Number(event.request.headers.get('content-length') ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > _maxWebhookBodyBytes) {
    return json({ ok: false, code: 'WEBHOOK_BODY_TOO_LARGE', error: 'Webhook body is too large.' }, { status: 413 });
  }
  let body: string;
  try {
    body = await _readBoundedWebhookBody(event.request);
  } catch (error) {
    if (!(error instanceof _WebhookBodyTooLargeError)) throw error;
    return json({ ok: false, code: 'WEBHOOK_BODY_TOO_LARGE', error: 'Webhook body is too large.' }, { status: 413 });
  }

  let verified;
  try {
    verified = await verifyResendWebhook(body, event.request.headers, secret);
  } catch (error) {
    const webhookError = error instanceof ResendWebhookError ? error : null;
    const status = webhookError?.code === 'missing_config'
      ? 503
      : webhookError && ['invalid_signature', 'expired'].includes(webhookError.code) ? 401 : 400;
    return json({ ok: false, code: webhookError?.code ?? 'INVALID_WEBHOOK', error: 'Webhook verification failed.' }, { status });
  }

  try {
    // On 53–55 no new legacy submission is permitted. Protect the old event
    // store from account-level callbacks for new/unknown real-v2 IDs. Exact
    // known historical legacy associations still use the unchanged handler.
    const marker=await env?.DB?.prepare("SELECT schema_version FROM workspace_schema_metadata WHERE schema_name='flaremail'").first<{schema_version:number}>();
    if(marker?.schema_version===53||marker?.schema_version===54||marker?.schema_version===55||marker?.schema_version===56){
      const normalized=normalizeResendWebhookEvent(verified.payload);
      const association=await env!.DB.prepare(`WITH candidate AS (
        SELECT s.message_id,s.user_id FROM workspace_delivery_statuses s
        WHERE s.provider='resend' AND s.provider_message_id=?1
        UNION
        SELECT a.message_id,a.user_id FROM workspace_delivery_attempts a
        JOIN workspace_delivery_statuses s ON s.message_id=a.message_id AND s.user_id=a.user_id
        WHERE a.provider='resend' AND s.provider='resend' AND a.provider_message_id=?1
      ) SELECT 1 FROM candidate c WHERE (SELECT count(*) FROM candidate)=1
        AND NOT EXISTS(SELECT 1 FROM workspace_real_send_intents r WHERE r.draft_id=c.message_id)
        AND NOT EXISTS(SELECT 1 FROM workspace_real_send_results r WHERE r.provider_message_id=?1 OR r.draft_id=c.message_id)
        AND NOT EXISTS(SELECT 1 FROM workspace_delivery_statuses s WHERE s.provider_message_id=?1
          AND (s.message_id<>c.message_id OR s.user_id<>c.user_id))
        AND NOT EXISTS(SELECT 1 FROM workspace_delivery_attempts a WHERE a.provider_message_id=?1
          AND (a.message_id<>c.message_id OR a.user_id<>c.user_id))`)
        .bind(normalized.providerMessageId).first();
      if(!association)return json({ok:true,duplicate:false,ignored:true,matched:false,messageId:null});
    }
    const result = await applyResendDeliveryWebhook(env, verified.svixId, verified.payload);
    return json({
      ok: true,
      ...result
    });
  } catch (error) {
    const classified = _classifyWebhookProcessingError(error);
    return json(
      {
        ok: false,
        code: classified.code,
        error: classified.message
      },
      { status: classified.status }
    );
  }
};
