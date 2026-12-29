import type { RequestHandler } from './$types';
import { apiSuccess,readJsonBytes,withApiHandler } from '$lib/server/http/api';
import { failedFileRecoveryScope,abandonFailedFile } from '$lib/server/workspace/failed-draft-file-recovery';

export const POST:RequestHandler=withApiHandler(async event=>{
  const {env,a}=await failedFileRecoveryScope(event);
  return apiSuccess(event,{operation:await abandonFailedFile(env,a,await readJsonBytes(event,{maxBytes:8192}))});
});
