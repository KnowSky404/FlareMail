import type { RequestHandler } from './$types';
import { ApiError, apiSuccess, withApiHandler } from '$lib/server/http/api';
import { getRequestEnv, requireWorkspaceMailboxSession } from '$lib/server/workspace-api';
import { collectionPage } from '$lib/server/workspace/collection-detail';

export const GET: RequestHandler = withApiHandler(async event => {
  const workspace = await requireWorkspaceMailboxSession(event);
  if (event.request.headers.has('x-collection-proof')) throw new ApiError(400, 'INVALID_COLLECTION_SELECTION', '请使用集合详情接口。');
  return apiSuccess(event, { page: await collectionPage(getRequestEnv(event)!, workspace, event.url.searchParams) });
});
