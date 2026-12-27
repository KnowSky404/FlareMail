import type { RequestHandler } from './$types';
import { withApiHandler } from '$lib/server/http/api';
import { readInline } from '$lib/server/workspace/inline';

export const GET: RequestHandler = withApiHandler(readInline);
