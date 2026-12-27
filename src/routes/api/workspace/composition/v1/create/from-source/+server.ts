import type { RequestHandler } from './$types';
import { apiSuccess, readJsonBytes, withApiHandler } from '$lib/server/http/api';
import { createFromSource, createScope } from '$lib/server/workspace/draft-create';

export const POST: RequestHandler = withApiHandler(async event => {
  const { env,a } = await createScope(event);
  const bytes = await readJsonBytes(event,{ maxBytes: 8192 });
  return apiSuccess(event,{ operation: await createFromSource(env,a,bytes) });
});
