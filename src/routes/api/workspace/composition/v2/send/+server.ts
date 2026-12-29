import type { RequestHandler } from './$types';
import { realSendHandler } from '$lib/server/workspace/real-send-route';

export const GET:RequestHandler=realSendHandler('lookup');
export const POST:RequestHandler=realSendHandler('confirm');
