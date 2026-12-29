import type { RequestHandler } from './$types';
import { apiSuccess,readJsonBytes,withApiHandler } from '$lib/server/http/api';
import { compositionScope } from '$lib/server/workspace/composition';
import { classifyDraftLineage } from '$lib/server/workspace/draft-lineage';
import { invalid } from '$lib/server/workspace/composition-fields';

export const POST:RequestHandler=withApiHandler(async event=>{
  const {env,a}=await compositionScope(event),headers=event.request.headers;
  if(headers.has('idempotency-key')||headers.has('content-encoding'))invalid();
  const bytes=await readJsonBytes(event,{maxBytes:8192});
  if(headers.has('content-length')&&Number(headers.get('content-length'))!==bytes.length)invalid();
  return apiSuccess(event,await classifyDraftLineage(env,a,bytes));
});
