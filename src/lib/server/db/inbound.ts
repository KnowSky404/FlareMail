export interface InboundMessageInsert {
  id: string;
  messageId: string | null;
  from: string;
  to: string;
  cc: string;
  toJson: string;
  ccJson: string;
  replyToJson: string;
  returnPath: string | null;
  deliveredTo: string | null;
  headersJson: string;
  authenticationResultsJson: string;
  subject: string;
  timestamp: string;
  snippet: string;
  textBody: string;
  htmlBody: string;
  inReplyTo: string | null;
  references: string | null;
  threadKey: string;
  dedupeKey: string;
  rawKey: string;
  rawSize: number;
  ownerUserId: string | null;
  mailDomainId: string;
  mailAddressId: string | null;
  recipientStatus: 'managed' | 'unregistered';
  bodyObjectId?: string | null;
}

export interface InboundIngestClaim {
  dedupeKey: string;
  storageId: string;
  claimToken: string;
  rawKey: string;
  status: 'processing' | 'completed';
}

const claimStorageId = () => crypto.randomUUID().replaceAll('-', '');

export async function claimInboundIngest(db: D1Database, dedupeKey: string, rawKeyForStorage: (storageId: string) => string, staleAfterMs = 15 * 60 * 1000): Promise<InboundIngestClaim | null> {
  const now = new Date().toISOString();
  const storageId = claimStorageId();
  const claimToken = crypto.randomUUID();
  await db.prepare(`
    INSERT INTO workspace_inbound_ingest_claims (dedupe_key, storage_id, claim_token, raw_key, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'processing', ?, ?)
    ON CONFLICT(dedupe_key) DO NOTHING
  `).bind(dedupeKey, storageId, claimToken, rawKeyForStorage(storageId), now, now).run();
  const current = await db.prepare(`
    SELECT dedupe_key, storage_id, claim_token, raw_key, status, updated_at
    FROM workspace_inbound_ingest_claims WHERE dedupe_key = ?
  `).bind(dedupeKey).first<{ dedupe_key: string; storage_id: string; claim_token: string; raw_key: string; status: 'processing' | 'completed'; updated_at: string }>();
  if (!current) throw new Error('Inbound ingest claim was not persisted.');
  const mapped = { dedupeKey: current.dedupe_key, storageId: current.storage_id, claimToken: current.claim_token, rawKey: current.raw_key, status: current.status } as InboundIngestClaim;
  if (current.status === 'completed') return mapped;
  if (current.claim_token === claimToken) return mapped;

  const staleBefore = new Date(Date.now() - staleAfterMs).toISOString();
  if (current.updated_at > staleBefore) return null;
  const replacementStorageId = claimStorageId();
  const replacementToken = crypto.randomUUID();
  const replaced = await db.prepare(`
    UPDATE workspace_inbound_ingest_claims
    SET storage_id = ?, claim_token = ?, raw_key = ?, updated_at = ?, completed_at = NULL
    WHERE dedupe_key = ? AND status = 'processing' AND updated_at <= ?
  `).bind(replacementStorageId, replacementToken, rawKeyForStorage(replacementStorageId), now, dedupeKey, staleBefore).run();
  if (replaced.meta?.changes === 0) return null;
  return { dedupeKey, storageId: replacementStorageId, claimToken: replacementToken, rawKey: rawKeyForStorage(replacementStorageId), status: 'processing' };
}

export async function completeInboundIngestClaim(db: D1Database, dedupeKey: string, claimToken: string) {
  const now = new Date().toISOString();
  const result = await db.prepare(`
    UPDATE workspace_inbound_ingest_claims SET status = 'completed', completed_at = ?, updated_at = ?
    WHERE dedupe_key = ? AND claim_token = ? AND status = 'processing'
  `).bind(now, now, dedupeKey, claimToken).run();
  if (result.meta?.changes === 0) throw new Error('Inbound ingest claim was lost before completion.');
}

export async function releaseInboundIngestClaim(db: D1Database, dedupeKey: string, claimToken: string) {
  await db.prepare(`DELETE FROM workspace_inbound_ingest_claims WHERE dedupe_key = ? AND claim_token = ? AND status = 'processing'`).bind(dedupeKey, claimToken).run();
}

export async function completeInboundIngestClaimForExistingMessage(db: D1Database, dedupeKey: string) {
  await db.prepare(`UPDATE workspace_inbound_ingest_claims SET status = 'completed', completed_at = ?, updated_at = ? WHERE dedupe_key = ? AND status = 'processing'`)
    .bind(new Date().toISOString(), new Date().toISOString(), dedupeKey).run();
}

export async function findInboundByDedupeKey(db: D1Database, dedupeKey: string) {
  return db.prepare(`SELECT id, raw_key FROM email_messages WHERE dedupe_key = ?`)
    .bind(dedupeKey).first<{ id: string; raw_key: string }>();
}

export function insertInboundMessage(db: D1Database, message: InboundMessageInsert) {
  return db.prepare(`
    INSERT INTO email_messages (
      id, message_id, "from", "to", cc, to_json, cc_json, reply_to_json,
      return_path, delivered_to, headers_json, authentication_results_json, subject, "timestamp", snippet,
      text_body, html_body, in_reply_to, "references", thread_key,
      direction, dedupe_key, idempotency_key, raw_key, raw_size, owner_user_id, body_object_id,
      mail_domain_id, mail_address_id, recipient_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'inbound', ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    message.id,
    message.messageId,
    message.from,
    message.to,
    message.cc,
    message.toJson,
    message.ccJson,
    message.replyToJson,
    message.returnPath,
    message.deliveredTo,
    message.headersJson,
    message.authenticationResultsJson,
    message.subject,
    message.timestamp,
    message.snippet,
    message.textBody,
    message.htmlBody,
    message.inReplyTo,
    message.references,
    message.threadKey,
    message.dedupeKey,
    message.dedupeKey,
    message.rawKey,
    message.rawSize,
    message.ownerUserId,
    message.bodyObjectId ?? null,
    message.mailDomainId,
    message.mailAddressId,
    message.recipientStatus
  );
}

export async function findOwnedInboundMessage(
  db: D1Database,
  userId: string,
  messageId: string,
  options: { includeBody?: boolean } = {}
) {
  return db.prepare(`
    SELECT id, message_id, "from", "to", cc, to_json, cc_json, reply_to_json,
      mail_domain_id, mail_address_id, recipient_status,
      return_path, delivered_to, headers_json, authentication_results_json, subject, "timestamp", snippet,
      ${options.includeBody === false ? "'' AS text_body, '' AS html_body" : 'text_body, html_body'}, in_reply_to, "references", thread_key,
      raw_key, raw_size, body_object_id, created_at
    FROM email_messages
    WHERE id = ? AND owner_user_id = ?
  `).bind(messageId, userId).first<{
    id: string;
    message_id: string | null;
    from: string;
    to: string;
    cc: string;
    to_json: string;
    cc_json: string;
    reply_to_json: string;
    mail_domain_id: string | null;
    mail_address_id: string | null;
    recipient_status: 'managed' | 'unregistered' | 'legacy-unmapped';
    return_path: string | null;
    delivered_to: string | null;
    headers_json: string;
    authentication_results_json: string;
    subject: string;
    timestamp: string;
    snippet: string;
    text_body: string;
    html_body: string;
    in_reply_to: string | null;
    references: string | null;
    thread_key: string;
    raw_key: string;
    raw_size: number;
    body_object_id: string | null;
    created_at: string;
  }>();
}

export async function findOwnedInboundState(
  db: D1Database,
  userId: string,
  messageId: string,
  options: { includeBody?: boolean; includeTrash?: boolean; includeReplyTo?: boolean } = {}
) {
  const bodyColumn = options.includeBody === false ? "''" : 'e.text_body';
  const replyToColumn = options.includeReplyTo ? 'e.reply_to_json' : "'[]'";
  return db.prepare(`
    SELECT e.id AS email_id, e."from", e."to", e.subject, e."timestamp", e.snippet, e.mail_address_id, e.mail_domain_id,
      ${replyToColumn} AS reply_to_json,
      e.inbox_category_v2, e.ai_inbox_category, e.message_id, e.in_reply_to, e."references", e.thread_key, ${bodyColumn} AS text_body, s.archived_at, s.quarantined_at, s.deleted_at, s.updated_at AS state_version,
      COALESCE(s.is_read, 0) AS is_read, COALESCE(s.is_starred, 0) AS is_starred
    FROM email_messages AS e LEFT JOIN workspace_email_states AS s
      ON s.user_id = ? AND s.email_message_id = e.id
    WHERE e.id = ? AND e.owner_user_id = ? ${options.includeTrash ? '' : 'AND s.deleted_at IS NULL'}
  `).bind(userId, messageId, userId).first<{
    inbox_category_v2: import('$lib/domain/mail').MailInboxCategory | null;
    ai_inbox_category: import('$lib/domain/mail').MailInboxCategory | null;
    email_id: string; from: string; to: string; subject: string; timestamp: string; snippet: string; reply_to_json: string;
    mail_address_id: string | null; mail_domain_id: string | null;
    message_id: string | null; in_reply_to: string | null; references: string | null; thread_key: string | null;
    text_body: string; archived_at: string | null; quarantined_at: string | null; deleted_at: string | null; state_version: string | null;
    is_read: number; is_starred: number;
  }>();
}

/** Read a bounded projection only while the inbound mail is accessible. */
export async function findAccessibleInboundBody(db: D1Database, ownerId: string, id: string, maxProjectionCharacters: number) {
  return db.prepare(`
    SELECT substr(e.text_body, 1, ?) AS text_body, substr(e.html_body, 1, ?) AS html_body, e.body_object_id
    FROM email_messages AS e LEFT JOIN workspace_email_states AS state
      ON state.user_id = e.owner_user_id AND state.email_message_id = e.id
    WHERE e.owner_user_id = ? AND e.id = ? AND state.deleted_at IS NULL AND state.quarantined_at IS NULL
  `).bind(maxProjectionCharacters + 1, maxProjectionCharacters + 1, ownerId, id)
    .first<{ text_body: string; html_body: string; body_object_id: string | null }>();
}

export async function findAccessibleInboundHeaders(db: D1Database, ownerId: string, id: string) {
  return db.prepare(`
    SELECT e.headers_json
    FROM email_messages AS e LEFT JOIN workspace_email_states AS state
      ON state.user_id = e.owner_user_id AND state.email_message_id = e.id
    WHERE e.owner_user_id = ? AND e.id = ? AND state.deleted_at IS NULL AND state.quarantined_at IS NULL
  `).bind(ownerId, id).first<{ headers_json: string }>();
}
