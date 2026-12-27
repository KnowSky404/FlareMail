import type { RequestHandler } from './$types';
import { apiSuccess, withApiHandler } from '$lib/server/http/api';
import { createScope, listCreateSenders } from '$lib/server/workspace/draft-create';

export const GET: RequestHandler = withApiHandler(async event => {
  const { env,a } = await createScope(event);
  return apiSuccess(event,await listCreateSenders(env.DB,a));
});
