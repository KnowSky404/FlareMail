import { ApiError } from '$lib/server/http/api';

/** Schema 53 binds an immutable real-send intent to the original draft.
 * Deny ordinary edits before staging body or attachment objects. Historical
 * schemas have no ledger, so never query it there. The database triggers
 * remain the authority for races between this read and a later transaction. */
export async function requireUnreservedDraft(db:D1Database,owner:string,draftId:string) {
  const version=await db.prepare("SELECT schema_version FROM workspace_schema_metadata WHERE schema_name='flaremail'")
    .first<{schema_version:number}>();
  if(version?.schema_version!==53&&version?.schema_version!==54&&version?.schema_version!==55&&version?.schema_version!==56)return;
  if(await db.prepare('SELECT 1 FROM workspace_real_send_intents WHERE owner_user_id=? AND draft_id=?')
    .bind(owner,draftId).first()){
    throw new ApiError(409,'REAL_DRAFT_RESERVED','该草稿已存在发送操作，只能查询原操作结果。',undefined,undefined,false);
  }
}
