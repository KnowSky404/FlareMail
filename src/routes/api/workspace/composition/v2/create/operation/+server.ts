import type { RequestHandler } from './$types';
import { apiSuccess,withApiHandler } from '$lib/server/http/api';
import { compositionScope } from '$lib/server/workspace/composition';
import { lookupDraftCreationLineage } from '$lib/server/workspace/draft-lineage';
import { invalid } from '$lib/server/workspace/composition-fields';

export const GET:RequestHandler=withApiHandler(async event=>{
  const {env,a}=await compositionScope(event);
  if(event.url.search||event.request.headers.has('idempotency-key'))invalid();
  return apiSuccess(event,await lookupDraftCreationLineage(env.DB,a,event.request.headers));
});
