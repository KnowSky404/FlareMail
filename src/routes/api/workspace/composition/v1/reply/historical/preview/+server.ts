import type { RequestHandler } from './$types';
import { apiSuccess,readJsonBytes,withApiHandler } from '$lib/server/http/api';
import { previewComposition } from '$lib/server/workspace/composition';
import { createScope } from '$lib/server/workspace/draft-create';

export const POST: RequestHandler = withApiHandler(async event => {
  const { env,a }=await createScope(event);
  return apiSuccess(event,await previewComposition(env,a,await readJsonBytes(event,{maxBytes:8192}),true));
});
