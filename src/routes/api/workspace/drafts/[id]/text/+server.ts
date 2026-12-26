import type { RequestHandler } from './$types';
import type { RequestEvent } from '@sveltejs/kit';
import { ApiError, apiSuccess, readJsonBytes, requirePathParam, withApiHandler } from '$lib/server/http/api';
import { getRequestEnv, requireWorkspaceMailboxSession } from '$lib/server/workspace-api';
import { lookupDraftText, patchDraftText, readDraftText, requireTextSchema, textRequestLimit } from '$lib/server/workspace/draft-text';

async function target(event: RequestEvent) {
  const { userId } = await requireWorkspaceMailboxSession(event);
  const env = getRequestEnv(event)!;
  const id = requirePathParam(event, 'id');
  const query = event.url.searchParams;
  if (!/^[A-Za-z0-9:_-]{1,256}$/u.test(id) || query.size !== 2 ||
      query.get('entityKind') !== 'draft' || query.get('folder') !== 'drafts') {
    throw new ApiError(400, 'DRAFT_TEXT_SCOPE_INVALID', '草稿范围无效。');
  }
  await requireTextSchema(env.DB);
  return { env, userId, id };
}

export const GET: RequestHandler = withApiHandler(async event => {
  const { env, userId, id } = await target(event);
  const operation = event.request.headers.get('x-draft-operation-id');
  const digest = event.request.headers.get('x-draft-request-sha256');
  if (operation !== null || digest !== null) {
    const receipt = await lookupDraftText(env.DB, userId, id, operation ?? '', digest ?? '');
    return apiSuccess(event, { operation: receipt });
  }
  return apiSuccess(event, await readDraftText(env, userId, id));
});

export const PATCH: RequestHandler = withApiHandler(async event => {
  const { env, userId, id } = await target(event);
  const bytes = await readJsonBytes(event, { maxBytes: textRequestLimit });
  return apiSuccess(event, { operation: await patchDraftText(env, userId, id, bytes) });
});
