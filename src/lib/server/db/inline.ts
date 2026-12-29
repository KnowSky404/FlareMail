import { activeTargetSql, type CollectionTarget } from './collection-detail';
import { actor, auth, type Actor } from './organization';

export type InlineTarget = CollectionTarget & {
  entityKind: 'inbound'; folder: 'inbox'; archive: boolean; envelopeRecipient: string;
};

export type InlineSource = {
  expires: string; observation: string; sentAt: string; archivedAt: string|null; html: string|null;
  bodyId: string|null; objectKey: string|null; objectDigest: string|null; objectSize: number|null;
  htmlBytes: number|null; textBytes: number|null; files: string;
};

// One snapshot. Include even non-ready CID rows to detect ambiguous mappings.
// Never substitute a D1 projection when a canonical body pointer exists.
export function inlineSource(db: D1Database, a: Actor, target: InlineTarget) {
  return db.prepare(`${actor}, target AS (${activeTargetSql(target)}), files AS MATERIALIZED (
    SELECT f.* FROM target t JOIN workspace_attachments f ON f.message_id=t.entityId
    WHERE f.relation_type='inbound' AND (f.content_id IS NOT NULL OR f.inline=1 OR f.disposition='inline')
    ORDER BY f.id LIMIT 51
  )
  SELECT s.expires_at AS expires,t.sentAt,t.archivedAt,t.bodyId,t.objectKey,t.objectDigest,t.objectSize,t.htmlBytes,t.textBytes,
    CASE WHEN t.bodyId IS NULL THEN m.html_body END AS html,
    json_array(actor.session,actor.selection,t.entityVersion,t.identityVersion,t.objectTime,t.id,t.addressEmail,
      t.addressId,t.domainId,m.message_id,m.dedupe_key,t.subject,
      CAST(v.generation AS TEXT),CAST(i.generation AS TEXT)) AS observation,
    (SELECT json_group_array(json_object('id',id,'message_id',message_id,'content_id',content_id,'inline',inline,
      'filename',filename,'content_type',content_type,'size',size,'sha256',sha256,'r2_key',r2_key,
      'disposition',disposition,'relation_type',relation_type,'state',state,'delete_after',delete_after,
      'created_at',created_at,'updated_at',updated_at,'folder',t.folder,'archived_at',t.archivedAt,
      'mail_created',m.created_at,'body_object_id',t.bodyId,'revision',state.updated_at)) FROM (SELECT * FROM files ORDER BY id)) AS files
  FROM target t CROSS JOIN actor JOIN email_messages m ON m.id=t.entityId
    LEFT JOIN workspace_email_states state ON state.user_id=actor.owner AND state.email_message_id=t.entityId
    JOIN workspace_sessions s ON s.id=? AND s.user_id=actor.owner
    JOIN workspace_filing_clock v ON v.singleton=1 JOIN workspace_send_clock i ON i.singleton=1
  WHERE (t.archivedAt IS NOT NULL)=? AND t.addressEmail COLLATE BINARY=?
    AND EXISTS (SELECT 1 FROM workspace_schema_metadata WHERE schema_name='flaremail' AND schema_version IN (52,53,54,55,56))
    AND (t.bodyId IS NOT NULL OR (t.inlineSource=1 AND length(CAST(m.html_body AS BLOB)) BETWEEN 1 AND 65532))
    AND (SELECT count(*) FROM files)<=50
    AND NOT EXISTS (SELECT 1 FROM files WHERE user_id<>actor.owner OR length(content_id)>256 OR
      length(filename)>255 OR length(r2_key)>1024 OR length(content_type)>127 OR length(id)>128)
    AND NOT EXISTS (SELECT 1 FROM workspace_attachments x JOIN files f ON x.r2_key=f.r2_key AND x.id IS NOT f.id)`)
    .bind(...auth(a),target.id.slice(6),target.folder,target.addressId,target.domainId,a.id,
      Number(target.archive),target.envelopeRecipient).first<InlineSource>();
}
