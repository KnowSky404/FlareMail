import type { RequestHandler } from './$types';
import { apiSuccess, readJsonBody, withApiHandler } from '$lib/server/http/api';
import { getRequestEnv, requireWorkspaceMailboxSession } from '$lib/server/workspace-api';
import { requireAiSettingsOwner } from '$lib/server/ai/settings';
import { readMailAiProviderSettings, saveMailAiProviderSettings } from '$lib/server/ai/provider-settings';

export const GET: RequestHandler = withApiHandler(async (event) => {
  const session = await requireWorkspaceMailboxSession(event);
  const env = getRequestEnv(event)!;
  await requireAiSettingsOwner(env, session.userId);
  return apiSuccess(event, await readMailAiProviderSettings(env, session.userId));
});

export const PATCH: RequestHandler = withApiHandler(async (event) => {
  const session = await requireWorkspaceMailboxSession(event);
  const env = getRequestEnv(event)!;
  await requireAiSettingsOwner(env, session.userId);
  return apiSuccess(event, await saveMailAiProviderSettings(env, session.userId,
    await readJsonBody<unknown>(event, { maxBytes: 12 * 1024 })));
});
