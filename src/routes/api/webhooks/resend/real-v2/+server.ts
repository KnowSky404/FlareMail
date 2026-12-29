import type { RequestHandler } from './$types';
import { handleRealV2Webhook } from '$lib/server/outbound/real-v2-webhook';

export const POST:RequestHandler=handleRealV2Webhook;
