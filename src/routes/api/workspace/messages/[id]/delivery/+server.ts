import type { RequestHandler } from './$types';
import { ApiError, apiSuccess, requirePathParam, withApiHandler } from '$lib/server/http/api';
import { getRequestEnv, requireWorkspaceMailboxSession } from '$lib/server/workspace-api';
import { getWorkspaceMessageDeliveryDetail } from '$lib/server/workspace';
import { parseMailRead } from '$lib/server/workspace/mail-read';

const eventTypes = new Set([
  'submission', 'email.sent', 'email.delivered', 'email.delivery_delayed', 'email.bounced',
  'email.failed', 'email.complained', 'email.suppressed', 'email.opened', 'email.clicked'
]);

function eventTime(value: string | null) {
  return value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}

export const GET: RequestHandler = withApiHandler(async (event) => {
  const session = await requireWorkspaceMailboxSession(event);
  const id = requirePathParam(event, 'id');
  const target = parseMailRead(id, event.url.searchParams, 'delivery');
  const detail = await getWorkspaceMessageDeliveryDetail(getRequestEnv(event), session, id);
  if (!detail) throw new ApiError(404, 'DELIVERY_DETAIL_NOT_FOUND', '当前邮件没有可用的投递回执。');

  // Web renders provider IDs. Neither reader needs raw webhook payloads or
  // free-form provider diagnostics. Typed reads expose only timeline facts.
  const typed = event.url.searchParams.has('entityKind');
  const events = detail.events.flatMap((event) => {
    const createdAt = eventTime(event.createdAt);
    if (!createdAt || !eventTypes.has(event.type)) return [];
    return [{ type: event.type, createdAt, ...(typed ? {} : {
      id: event.id, summary: '', providerMessageId: event.providerMessageId
    }) }];
  });
  const timeline = {
    messageId: id, status: detail.status, resultKind: detail.resultKind,
    lastEvent: detail.lastEvent && eventTypes.has(detail.lastEvent) ? detail.lastEvent : null,
    lastEventAt: eventTime(detail.lastEventAt), events
  };
  return apiSuccess(event, { detail: typed
    ? { ...timeline, ownerUserId: session.userId, entityKind: target.entityKind, folder: target.folder }
    : { ...timeline, provider: detail.provider, attention: detail.attention }
  });
});
