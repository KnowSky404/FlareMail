import type { RequestHandler } from './$types';
import type { RequestEvent } from '@sveltejs/kit';
import { apiSuccess, readJsonBytes, withApiHandler } from '$lib/server/http/api';
import { getRequestEnv, requireWorkspaceMailboxSession } from '$lib/server/workspace-api';
import { invalid, lookupRestore, requireRestoreSchema, restore, restoreDetail, restoreList, target } from '$lib/server/workspace/trash-restore';

async function scope(event: RequestEvent) {
  const user = await requireWorkspaceMailboxSession(event);
  const db = getRequestEnv(event)!.DB;
  await requireRestoreSchema(db);
  const headers = event.request.headers;
  return { user, db, query: event.url.searchParams, revision: headers.get('x-trash-revision'),
    operation: headers.get('x-trash-operation-id'), digest: headers.get('x-trash-request-sha256') };
}

export const GET: RequestHandler = withApiHandler(async event => {
  const { db, user, query, revision, operation, digest } = await scope(event);
  if (operation !== null || digest !== null) {
    if (revision !== null) invalid();
    return apiSuccess(event, { operation: await lookupRestore(db, user, target(query), operation ?? '', digest ?? '') });
  }
  if (revision !== null) return apiSuccess(event, await restoreDetail(db, user, target(query), revision));
  return apiSuccess(event, await restoreList(db, user, query));
});

export const POST: RequestHandler = withApiHandler(async event => {
  const { db, user, query, revision, operation, digest } = await scope(event);
  if (revision !== null || operation !== null || digest !== null) invalid();
  const bytes = await readJsonBytes(event, { maxBytes: 4096 });
  return apiSuccess(event, { operation: await restore(db, user, target(query), bytes) });
});
