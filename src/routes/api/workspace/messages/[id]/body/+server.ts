import type { RequestHandler } from './$types';
import { ApiError, apiSuccess, requirePathParam, withApiHandler } from '$lib/server/http/api';
import { getRequestEnv, requireWorkspaceMailboxSession } from '$lib/server/workspace-api';
import { isInboundMessageId } from '$lib/domain/mail';
import { listAttachmentsForEntity } from '$lib/server/db/attachments';
import { parseMailRead, readMailBody } from '$lib/server/workspace/mail-read';

export const GET: RequestHandler = withApiHandler(async (event) => {
  const session = await requireWorkspaceMailboxSession(event);
  if (event.request.headers.has('x-search-proof')) throw new ApiError(400, 'INVALID_ACTIVE_SEARCH', '请使用搜索正文接口。');
  const env = getRequestEnv(event);
  if (!env?.DB) throw new ApiError(503, 'BODY_STORAGE_UNAVAILABLE', '正文存储服务暂不可用。');
  const id = requirePathParam(event, 'id');
  const target = parseMailRead(id, event.url.searchParams, 'body');
  // An inbound-looking workspace ID needs an explicit type on its download link.
  const scope = target.entityKind === 'message' && target.folder && isInboundMessageId(id)
    ? `?entityKind=message&folder=${target.folder}` : '';
  const attachments = target.entityKind === 'message'
    ? (await listAttachmentsForEntity(env.DB, session.userId, 'message', id)).map((attachment) => ({
        id: attachment.id,
        filename: attachment.filename,
        contentType: attachment.content_type,
        size: attachment.size,
        inline: attachment.disposition === 'inline',
        contentId: attachment.content_id,
        disposition: attachment.disposition,
        state: attachment.state,
        sha256: attachment.sha256,
        downloadUrl: `/api/workspace/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachment.id)}${scope}`
      }))
    : [];
  const result = await readMailBody(env, session.userId, id, target);
  return apiSuccess(event, { ...result, attachments });
});
