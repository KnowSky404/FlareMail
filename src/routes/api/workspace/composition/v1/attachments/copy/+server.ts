import type { RequestHandler } from './$types';
import { apiSuccess, withApiHandler } from '$lib/server/http/api';
import { copyDraftFile, copyScope } from '$lib/server/workspace/forward-file-copy';

export const POST: RequestHandler = withApiHandler(async event => {
  const { env,a,bytes }=await copyScope(event);
  return apiSuccess(event,{operation:await copyDraftFile(env,a,bytes)});
});
