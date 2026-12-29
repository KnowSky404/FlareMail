import type { RequestHandler } from './$types';
import { hashSessionToken } from '$lib/server/auth/token';
import { isWorkspaceRuntimeSchemaVersion } from '$lib/server/db/schema-version';
import { ApiError, apiSuccess, withApiHandler } from '$lib/server/http/api';
import { getRequestEnv, requireWorkspaceMailboxSession } from '$lib/server/workspace-api';

/** Web transport-family discovery only. This is not a V2 capability check,
 * provider readiness signal or send permission. Unsupported/missing state
 * never implies that legacy direct send is safe. */
export const GET: RequestHandler = withApiHandler(async event => {
  const session=await requireWorkspaceMailboxSession(event);
  if(event.url.search || event.request.headers.has('idempotency-key')
    || event.request.headers.has('x-composition-operation-id') || event.request.headers.has('x-composition-request-sha256')){
    throw new ApiError(400,'INVALID_REQUEST','发送模式查询参数无效。');
  }
  const token=event.locals.workspaceSessionToken;
  if(!token)throw new ApiError(401,'AUTHENTICATION_REQUIRED','请先登录工作台。');
  const db=getRequestEnv(event)!.DB;
  const row=await db.prepare(`SELECT m.schema_version AS schemaVersion,u.id AS ownerUserId
    FROM workspace_schema_metadata m
    JOIN workspace_owner o ON o.singleton=1
    JOIN workspace_users u ON u.id=o.user_id
    JOIN workspace_sessions s ON s.user_id=u.id
    WHERE m.schema_name='flaremail' AND u.id=? AND s.id=? AND s.token_hash=? AND s.auth_method=?
      AND s.principal_id IS ? AND s.revoked_at IS NULL AND julianday(s.expires_at)>julianday('now')`)
    .bind(session.userId,session.id,await hashSessionToken(token),session.authMethod??'local',session.principalId??null)
    .first<{schemaVersion:number;ownerUserId:string}>();
  if(!row || !isWorkspaceRuntimeSchemaVersion(row.schemaVersion)||row.schemaVersion>54){
    throw new ApiError(503,'SEND_MODE_UNAVAILABLE','无法确认当前发送模式。',undefined,undefined,false);
  }
  return apiSuccess(event,{version:1,ownerUserId:row.ownerUserId,schemaVersion:row.schemaVersion,
    mode:row.schemaVersion>=53?'real-v2':'legacy'});
});
