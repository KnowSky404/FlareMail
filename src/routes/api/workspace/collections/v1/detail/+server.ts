import type { RequestHandler } from './$types';
import { apiSuccess, withApiHandler } from '$lib/server/http/api';
import { getRequestEnv, requireWorkspaceMailboxSession } from '$lib/server/workspace-api';
import { collectionDetail } from '$lib/server/workspace/collection-detail';

export const GET: RequestHandler = withApiHandler(async event => {
  const workspace = await requireWorkspaceMailboxSession(event);
  return apiSuccess(event, await collectionDetail(getRequestEnv(event)!, workspace, event.url.searchParams,
    event.request.headers.get('x-collection-proof')));
});
