import type { RequestHandler } from './$types';
import { apiSuccess, readJsonBytes, withApiHandler } from '$lib/server/http/api';
import { createDraft, createScope, lookupCreation } from '$lib/server/workspace/draft-create';

export const GET: RequestHandler = withApiHandler(async event => {
  const { env,a } = await createScope(event,true);
  return apiSuccess(event,{ operation: await lookupCreation(env.DB,a,event.request.headers) });
});

export const POST: RequestHandler = withApiHandler(async event => {
  const { env,a } = await createScope(event);
  const bytes = await readJsonBytes(event,{ maxBytes: 2 * 1024 * 1024 });
  return apiSuccess(event,{ operation: await createDraft(env,a,bytes) });
});
