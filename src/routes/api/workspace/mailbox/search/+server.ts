import type { RequestHandler } from './$types';
import { ApiError, apiSuccess, withApiHandler } from '$lib/server/http/api';
import { getRequestEnv, requireWorkspaceMailboxSession } from '$lib/server/workspace-api';
import { activeSearchPage } from '$lib/server/workspace/active-search';

export const GET: RequestHandler = withApiHandler(async event => {
  const workspace = await requireWorkspaceMailboxSession(event);
  if (event.request.headers.has('x-search-proof')) throw new ApiError(400, 'INVALID_ACTIVE_SEARCH', '请使用搜索正文接口。');
  return apiSuccess(event, { page: await activeSearchPage(getRequestEnv(event)!.DB, workspace, event.url.searchParams) });
});
