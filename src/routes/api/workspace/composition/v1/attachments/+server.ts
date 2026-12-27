import type { RequestHandler } from './$types';
import { apiSuccess, withApiHandler } from '$lib/server/http/api';
import { changeFile, fileFrame, fileScope, lookupFile } from '$lib/server/workspace/draft-files';

export const GET: RequestHandler = withApiHandler(async event => {
  const { env,a } = await fileScope(event);
  return apiSuccess(event,{ operation: await lookupFile(env.DB,a,event.url.searchParams,event.request.headers) });
});

export const POST: RequestHandler = withApiHandler(async event => {
  const { env,a } = await fileScope(event);
  return apiSuccess(event,{ operation: await changeFile(env,a,await fileFrame(event.request)) });
});
