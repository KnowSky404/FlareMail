import type { RequestHandler } from './$types';
import { getRequestEnv, requireWorkspaceSession } from '$lib/server/workspace-api';
import { authorizeCidAttachment } from '$lib/server/workspace/cid-capability';
import { ApiError, requirePathParam, withApiHandler } from '$lib/server/http/api';
import { exportMailFile, exportScope } from '$lib/server/workspace/mail-export';

export const GET: RequestHandler = withApiHandler(async (event) => {
  const params = event.url.searchParams;
  const capability = [...params.keys()].some((key) => key.startsWith('cid_'));
  const session = capability ? null : requireWorkspaceSession(event);
  if (event.request.headers.has('x-inbox-revision') || event.request.headers.has('x-attachment-revision') || event.request.headers.has('x-attachment-sha256')) {
    throw new ApiError(400, 'INVALID_ATTACHMENT_SCOPE', '限定版本的请求必须使用附件导出接口。');
  }
  const id = requirePathParam(event, 'id');
  const attachmentId = requirePathParam(event, 'attachmentId');
  if (!/^[A-Za-z0-9:._-]{1,256}$/u.test(attachmentId)) throw new ApiError(400, 'INVALID_ATTACHMENT_ID', '附件标识无效。');
  const scope = exportScope(id, params, false);
  const env = getRequestEnv(event);
  if (!env?.DB) throw new ApiError(503, 'ATTACHMENT_STORAGE_UNAVAILABLE', '附件存储服务暂不可用。');
  const owner = session?.userId ?? await authorizeCidAttachment(env.DB, id, attachmentId, params);
  if (!owner || (scope.cid && event.locals.workspaceSession && event.locals.workspaceSession.userId !== owner)) {
    throw new ApiError(401, 'AUTHENTICATION_REQUIRED', '请先登录工作台。');
  }
  return exportMailFile(env, owner, id, scope, attachmentId);
});
