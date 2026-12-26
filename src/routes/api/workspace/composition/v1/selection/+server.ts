import type { RequestHandler } from './$types';
import { apiSuccess, readJsonBytes, withApiHandler } from '$lib/server/http/api';
import { compositionScope, selectComposition } from '$lib/server/workspace/composition';

export const POST: RequestHandler = withApiHandler(async event => {
  const { env,a } = await compositionScope(event);
  return apiSuccess(event,await selectComposition(env,a,await readJsonBytes(event,{ maxBytes: 8192 })));
});
