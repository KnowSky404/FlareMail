import type { RequestHandler } from './$types';
import { apiSuccess,readJsonBytes,withApiHandler } from '$lib/server/http/api';
import { failedFileRecoveryScope,selectFailedFileRecovery } from '$lib/server/workspace/failed-draft-file-recovery';

export const POST:RequestHandler=withApiHandler(async event=>{
  const {env,a}=await failedFileRecoveryScope(event);
  return apiSuccess(event,await selectFailedFileRecovery(env,a,await readJsonBytes(event,{maxBytes:8192})));
});
