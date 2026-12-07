import type { RequestHandler } from './$types';
import { isMailAiTranslationLanguage } from '$lib/domain/mail/ai';
import { ApiError, apiSuccess, readJsonBody, requirePathParam, withApiHandler } from '$lib/server/http/api';
import { getRequestEnv, requireWorkspaceMailboxSession } from '$lib/server/workspace-api';
import { translateWorkspaceMail } from '$lib/server/workspace/ai';

export const POST: RequestHandler = withApiHandler(async (event) => {
  const session = await requireWorkspaceMailboxSession(event);
  const payload = await readJsonBody<Record<string, unknown>>(event, { maxBytes: 1024 });
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
    Object.keys(payload).length !== 1 || !isMailAiTranslationLanguage(payload.language)) {
    throw new ApiError(400, 'AI_INVALID_REQUEST', 'Invalid translation request.');
  }
  return apiSuccess(event, await translateWorkspaceMail(
    getRequestEnv(event)!, session, requirePathParam(event, 'id'), payload.language
  ));
});
