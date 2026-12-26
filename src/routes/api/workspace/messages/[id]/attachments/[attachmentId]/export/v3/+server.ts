import type { RequestHandler } from './$types';
import { apiSuccess, requirePathParam, withApiHandler } from '$lib/server/http/api';
import { getRequestEnv, requireWorkspaceMailboxSession } from '$lib/server/workspace-api';
import { attachmentExport } from '$lib/server/workspace/attachment-export';

export const GET: RequestHandler = withApiHandler(async event => {
  const { userId, id: sessionId } = await requireWorkspaceMailboxSession(event);
  const result = await attachmentExport(getRequestEnv(event)!, userId,
    requirePathParam(event, 'id'), requirePathParam(event, 'attachmentId'),
    event.url.searchParams, event.request.headers, { sessionId });
  return result instanceof Response ? result : apiSuccess(event, result);
});
