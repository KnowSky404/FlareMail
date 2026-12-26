import type { RequestHandler } from './$types';
import { apiSuccess, readJsonBytes, withApiHandler } from '$lib/server/http/api';
import { organizationScope, previewOrganization } from '$lib/server/workspace/organization';

export const POST: RequestHandler = withApiHandler(async event => {
  const { db, actor } = await organizationScope(event);
  const bytes = await readJsonBytes(event,{ maxBytes: 32768 });
  return apiSuccess(event,await previewOrganization(db,actor,bytes));
});
