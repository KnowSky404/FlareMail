import type { RequestHandler } from './$types';
import { apiSuccess, readJsonBytes, withApiHandler } from '$lib/server/http/api';
import { confirmSend, lookupSend, sendScope } from '$lib/server/workspace/confirmed-send';

export const GET: RequestHandler = withApiHandler(async event => {
  const { env,a } = await sendScope(event);
  return apiSuccess(event,{ operation: await lookupSend(env.DB,a,event.url.searchParams,event.request.headers) });
});

export const POST: RequestHandler = withApiHandler(async event => {
  const { env,a } = await sendScope(event);
  const bytes = await readJsonBytes(event,{ maxBytes: 32768 });
  return apiSuccess(event,{ operation: await confirmSend(env,a,bytes) });
});
