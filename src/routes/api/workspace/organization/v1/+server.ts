import type { RequestHandler } from './$types';
import { apiSuccess, readJsonBytes, withApiHandler } from '$lib/server/http/api';
import { lookupOrganization, organizationScope, organize, previewOrganization } from '$lib/server/workspace/organization';

export const GET: RequestHandler = withApiHandler(async event => {
  const { db, actor, operation, digest } = await organizationScope(event);
  if (operation !== null || digest !== null) {
    return apiSuccess(event,{ operation: await lookupOrganization(db,actor,operation ?? '',digest ?? '') });
  }
  return apiSuccess(event,await previewOrganization(db,actor));
});

export const POST: RequestHandler = withApiHandler(async event => {
  const { db, actor } = await organizationScope(event);
  const bytes = await readJsonBytes(event,{ maxBytes: 32768 });
  return apiSuccess(event,{ operation: await organize(db,actor,bytes) });
});
