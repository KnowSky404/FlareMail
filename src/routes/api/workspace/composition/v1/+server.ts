import type { RequestHandler } from './$types';
import { apiSuccess, readJsonBytes, withApiHandler } from '$lib/server/http/api';
import { compositionScope, lookupComposition, patchComposition } from '$lib/server/workspace/composition';

export const GET: RequestHandler = withApiHandler(async event => {
  const { env,a } = await compositionScope(event);
  return apiSuccess(event,{ operation: await lookupComposition(env.DB,a,event.url.searchParams,event.request.headers) });
});

export const PATCH: RequestHandler = withApiHandler(async event => {
  const { env,a } = await compositionScope(event);
  const bytes = await readJsonBytes(event,{ maxBytes: 2 * 1024 * 1024 });
  return apiSuccess(event,{ operation: await patchComposition(env,a,bytes) });
});
