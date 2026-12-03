import type { RequestHandler } from './$types';
import { fromInboundMessageId, isInboundMessageId } from '$lib/domain/mail';
import { ONE_CLICK_UNSUBSCRIBE } from '$lib/domain/mail/unsubscribe';
import { findAccessibleInboundHeaders } from '$lib/server/db/inbound';
import { readInboundHeaders } from '$lib/server/inbound/headers';
import { ApiError, requirePathParam, withApiHandler } from '$lib/server/http/api';
import { getRequestEnv, requireWorkspaceSession } from '$lib/server/workspace-api';

// The GET prepares a sandboxed document. Only a message from the confirming
// reader initiates contact with the recipient's unsubscribe service.
export const GET: RequestHandler = withApiHandler(async (event) => {
  const session = requireWorkspaceSession(event);
  const env = getRequestEnv(event);
  const id = requirePathParam(event, 'id');
  if (!isInboundMessageId(id)) throw new ApiError(404, 'UNSUBSCRIBE_NOT_FOUND', '找不到可退订的邮件。');
  if (!env?.DB) throw new ApiError(503, 'INBOUND_STORAGE_UNAVAILABLE', '入站存储服务暂不可用。');
  const stored = await findAccessibleInboundHeaders(env.DB, session.userId, fromInboundMessageId(id));
  const unsubscribe = stored && readInboundHeaders(stored.headers_json, event.url.origin).unsubscribe;
  if (!unsubscribe?.oneClick) throw new ApiError(404, 'UNSUBSCRIBE_NOT_FOUND', '找不到可退订的邮件。');
  const origin = new URL(unsubscribe.url).origin;
  if (origin !== event.url.searchParams.get('target')) throw new ApiError(409, 'UNSUBSCRIBE_TARGET_CHANGED', '退订网站地址已变更。');
  const target = JSON.stringify(unsubscribe.url).replaceAll('<', '\\u003c');
  const nonce = crypto.randomUUID();
  return new Response(`<!doctype html><meta charset="utf-8"><title>Unsubscribe request</title>
<script nonce="${nonce}">
window.addEventListener('message', async function receive(event) {
  if (event.source !== parent || event.origin !== location.origin || event.ports.length !== 1) return;
  if (event.data !== 'unsubscribe') return;
  window.removeEventListener('message', receive);
  const port = event.ports[0];
  try {
    const response = await fetch(${target}, {
      method: 'POST',
      body: new URLSearchParams(${JSON.stringify(ONE_CLICK_UNSUBSCRIBE)}),
      mode: 'cors',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer'
    });
    port.postMessage(response.ok ? 'accepted' : 'rejected');
  } catch {
    // A sender can process the POST even when CORS hides the response.
    port.postMessage('unconfirmed');
  } finally {
    port.close();
  }
});
</script>`, {
    headers: {
      'cache-control': 'private, no-store',
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; connect-src ${origin}; base-uri 'none'; frame-ancestors 'self'; form-action 'none'; sandbox allow-scripts`,
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'SAMEORIGIN'
    }
  });
});
