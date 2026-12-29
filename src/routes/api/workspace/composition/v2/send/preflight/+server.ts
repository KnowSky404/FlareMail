import type { RequestHandler } from './$types';
import { realSendHandler } from '$lib/server/workspace/real-send-route';

export const GET:RequestHandler=realSendHandler('capability');
export const POST:RequestHandler=realSendHandler('preflight');
