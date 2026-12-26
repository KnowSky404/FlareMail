import type { RequestHandler } from './$types';
import { apiSuccess, withApiHandler } from '$lib/server/http/api';
import { getRequestEnv, requireWorkspaceMailboxSession } from '$lib/server/workspace-api';
import { activeSearchBody } from '$lib/server/workspace/active-search';

export const GET: RequestHandler = withApiHandler(async event => {
  const workspace = await requireWorkspaceMailboxSession(event);
  return apiSuccess(event, await activeSearchBody(getRequestEnv(event)!, workspace, event.url.searchParams,
    event.request.headers.get('x-search-proof')));
});
