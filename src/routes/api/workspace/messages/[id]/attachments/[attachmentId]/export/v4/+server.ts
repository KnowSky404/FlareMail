import type { RequestHandler } from './$types';
import { apiSuccess, withApiHandler } from '$lib/server/http/api';
import { binaryExport } from '$lib/server/workspace/binary-export';

export const GET: RequestHandler = withApiHandler(async event => {
  const result = await binaryExport(event);
  return result instanceof Response ? result : apiSuccess(event,result);
});
