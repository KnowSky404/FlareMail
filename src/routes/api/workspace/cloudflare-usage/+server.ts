import { z } from 'zod';
import type { RequestHandler } from './$types';
import { cloudflarePlanModes } from '$lib/domain/cloudflare-usage';
import { loadCloudflareUsage, readPlanMode, savePlanMode } from '$lib/server/cloudflare-usage';
import { ApiError, apiSuccess, readJsonBody, withApiHandler } from '$lib/server/http/api';
import { getRequestEnv, requireWorkspaceMailboxSession } from '$lib/server/workspace-api';

export const GET: RequestHandler = withApiHandler(async (event) => {
  const { userId } = await requireWorkspaceMailboxSession(event);
  const env = getRequestEnv(event)!;
  const mode = await readPlanMode(env.DB, userId);
  return apiSuccess(event, await loadCloudflareUsage(env, mode));
});

export const PATCH: RequestHandler = withApiHandler(async (event) => {
  const { userId } = await requireWorkspaceMailboxSession(event);
  const env = getRequestEnv(event)!;
  const body = z.object({ mode: z.enum(cloudflarePlanModes) }).safeParse(await readJsonBody(event, { maxBytes: 256 }));
  if (!body.success) throw new ApiError(400, 'INVALID_CLOUDFLARE_PLAN', 'Cloudflare 套餐选择无效。', undefined, undefined, false);
  await savePlanMode(env.DB, userId, body.data.mode);
  return apiSuccess(event, await loadCloudflareUsage(env, body.data.mode));
});
