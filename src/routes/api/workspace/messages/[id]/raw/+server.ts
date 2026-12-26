import type { RequestHandler } from './$types';
import { getRequestEnv, requireWorkspaceSession } from '$lib/server/workspace-api';
import { ApiError, requirePathParam, withApiHandler } from '$lib/server/http/api';
import { exportMailFile, exportScope } from '$lib/server/workspace/mail-export';

export const GET: RequestHandler = withApiHandler(async (event) => {
  const session = requireWorkspaceSession(event);
  const id = requirePathParam(event, 'id');
  const scope = exportScope(id, event.url.searchParams, true);
  const env = getRequestEnv(event);
  if (!env?.DB) throw new ApiError(503, 'RAW_STORAGE_UNAVAILABLE', '原始邮件存储服务暂不可用。');
  return exportMailFile(env, session.userId, id, scope);
});
