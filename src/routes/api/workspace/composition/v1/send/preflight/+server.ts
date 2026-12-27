import type { RequestHandler } from './$types';
import { apiSuccess, readJsonBytes, withApiHandler } from '$lib/server/http/api';
import { preflightSend, sendScope } from '$lib/server/workspace/confirmed-send';

export const POST: RequestHandler = withApiHandler(async event => {
  const { env,a } = await sendScope(event);
  const bytes = await readJsonBytes(event,{ maxBytes: 32768 });
  return apiSuccess(event,{ preview: await preflightSend(env,a,bytes) });
});
