import { Database } from 'bun:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import {
  listTelegramDeliveryPage,
  activateTelegramBinding,
  claimTelegramDelivery,
  reserveTelegramAiAttempt,
  isReservedTelegramAiAuthorized,
  cleanupTelegramState,
  consumeTelegramActionLimit,
  consumeTelegramChallenge,
  createTelegramChallenge,
  findTelegramBinding,
  hasTelegramTables,
  hasInteractiveTelegramTables,
  readTelegramWebhookIdentity,
  saveTelegramWebhookIdentity,
  revokeTelegramBinding,
  insertTelegramDeliveryIfEligible,
  markTelegramExternalStarted,
  markTelegramSent,
  retryTelegramDelivery,
  updateTelegramSettings
} from './telegram';
import { FLAREMAIL_SCHEMA_VERSION } from './schema-version';
import {
  attachTelegramInteractionMessage, claimTelegramInteraction, cleanupTelegramInteractions,
  createTelegramInteraction, finishTelegramInteraction, getTelegramInteraction, getTelegramReplyDelivery,
  getTelegramReplyPrompt, isTelegramInteractionAuthorized, telegramInteractionScope
} from './telegram-interactions';

class SqliteStatement {
  private values: unknown[] = [];
  constructor(private readonly db: Database, private readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this as unknown as D1PreparedStatement; }
  first<T>() { return Promise.resolve((this.db.query(this.sql).get(...this.values as never[]) as T | null) ?? null); }
  all<T>() { return Promise.resolve({ success: true, results: this.db.query(this.sql).all(...this.values as never[]) as T[] }); }
  runSync<T>() {
    const result = this.db.query(this.sql).run(...this.values as never[]);
    return { success: true, results: [] as T[], meta: { changes: Number(result.changes ?? 0) } };
  }
  run<T>() { return Promise.resolve(this.runSync<T>()); }
}

class SqliteD1 {
  constructor(readonly db: Database) {}
  prepare(sql: string) { return new SqliteStatement(this.db, sql) as unknown as D1PreparedStatement; }
  batch(statements: D1PreparedStatement[]) {
    return Promise.resolve(this.db.transaction(() => statements.map((statement) => (statement as unknown as SqliteStatement).runSync()))());
  }
}

function database(legacy = false) {
  const db = new Database(':memory:');
  if (legacy) {
    const directory = new URL('../../../../migrations/', import.meta.url);
    for (const file of readdirSync(directory).filter((name) => /^\d{4}_.+\.sql$/.test(name)).sort()) {
      if (file === '0044_telegram_interactive_mail.sql') break;
      db.exec(readFileSync(new URL(file, directory), 'utf8'));
    }
  } else {
    db.exec(readFileSync(new URL('../../../../schema.sql', import.meta.url), 'utf8'));
    db.query(`INSERT INTO workspace_schema_metadata (schema_name, schema_version, updated_at)
      VALUES ('flaremail', ?, '2026-09-09T00:00:00.000Z')`).run(FLAREMAIL_SCHEMA_VERSION);
  }
  db.query(`INSERT INTO workspace_users (id, login_email, name, role, email, company, location, timezone, forwarding_enabled, signature, incoming_sequence)
    VALUES ('user-1', 'owner@example.test', 'Owner', 'Owner', 'profile@example.test', '', '', 'UTC', 0, '', 0)`).run();
  return { db, d1: new SqliteD1(db) };
}

describe('Telegram D1 state', () => {
  test('fails closed until the exact Telegram schema and current migration metadata are present', async () => {
    const { db, d1 } = database();
    expect(await hasTelegramTables(d1 as unknown as D1Database)).toBe(true);
    expect(await hasInteractiveTelegramTables(d1 as unknown as D1Database)).toBe(true);
    db.query(`UPDATE workspace_schema_metadata SET schema_version = 43 WHERE schema_name = 'flaremail'`).run();
    expect(await hasTelegramTables(d1 as unknown as D1Database)).toBe(true);
    expect(await hasInteractiveTelegramTables(d1 as unknown as D1Database)).toBe(false);
    db.query(`UPDATE workspace_schema_metadata SET schema_version = 28 WHERE schema_name = 'flaremail'`).run();
    expect(await hasTelegramTables(d1 as unknown as D1Database)).toBe(false);
    db.query(`UPDATE workspace_schema_metadata SET schema_version = ? WHERE schema_name = 'flaremail'`).run(FLAREMAIL_SCHEMA_VERSION + 1);
    expect(await hasTelegramTables(d1 as unknown as D1Database)).toBe(false);

    db.query(`UPDATE workspace_schema_metadata SET schema_version = 21 WHERE schema_name = 'flaremail'`).run();
    expect(await hasTelegramTables(d1 as unknown as D1Database)).toBe(false);
  });

  test('consumes a challenge once and keeps the candidate disabled', async () => {
    const { db, d1 } = database();
    await createTelegramChallenge(d1 as unknown as D1Database, 'user-1', 'challenge-1', 'token-hash', '2999-01-01T00:00:00.000Z');
    const input = {
      updateId: '100', processingToken: 'processing-1', challengeHash: 'token-hash',
      telegramUserId: '42', telegramChatId: '42', telegramUsername: 'alice',
      telegramDisplayName: 'Alice', now: '2026-09-09T12:00:00.000Z'
    } as const;
    expect(await consumeTelegramChallenge(d1 as unknown as D1Database, input)).toBe('bound');
    expect(await consumeTelegramChallenge(d1 as unknown as D1Database, { ...input, processingToken: 'processing-2' })).toBe('duplicate');
    expect(db.query(`SELECT state, enabled, telegram_chat_id FROM workspace_telegram_bindings WHERE user_id = 'user-1'`).get())
      .toEqual({ state: 'candidate', enabled: 0, telegram_chat_id: '42' });
    expect(db.query(`SELECT status, result_code FROM workspace_telegram_updates WHERE update_id = '100'`).get())
      .toEqual({ status: 'processed', result_code: 'bound' });
  });

  test('finalizes invalid and conflicting challenge updates in the same batch', async () => {
    const invalid = database();
    expect(await consumeTelegramChallenge(invalid.d1 as unknown as D1Database, {
      updateId: 'invalid-update', processingToken: 'invalid-processing', challengeHash: 'missing-hash',
      telegramUserId: '42', telegramChatId: '42', telegramUsername: null, telegramDisplayName: 'Alice',
      now: '2026-09-09T12:00:00.000Z'
    })).toBe('invalid');
    expect(invalid.db.query(`SELECT status, result_code FROM workspace_telegram_updates WHERE update_id = 'invalid-update'`).get())
      .toEqual({ status: 'ignored', result_code: 'invalid_challenge' });

    const conflict = database();
    conflict.db.query(`INSERT INTO workspace_users (id, login_email, name, role, email, company, location, timezone, forwarding_enabled, signature, incoming_sequence)
      VALUES ('user-2', 'second@example.test', 'Second', 'Owner', 'second@example.test', '', '', 'UTC', 0, '', 0)`).run();
    conflict.db.query(`INSERT INTO workspace_telegram_bindings
      (user_id, binding_id, state, telegram_user_id, telegram_chat_id, enabled, authorization_version, created_at, updated_at)
      VALUES ('user-2', 'binding-2', 'active', '99', '99', 1, 1, '2026-09-09T00:00:00.000Z', '2026-09-09T00:00:00.000Z')`).run();
    await createTelegramChallenge(conflict.d1 as unknown as D1Database, 'user-1', 'challenge-conflict', 'conflict-hash', '2999-01-01T00:00:00.000Z');
    expect(await consumeTelegramChallenge(conflict.d1 as unknown as D1Database, {
      updateId: 'conflict-update', processingToken: 'conflict-processing', challengeHash: 'conflict-hash',
      telegramUserId: '99', telegramChatId: '99', telegramUsername: null, telegramDisplayName: 'Other',
      now: '2026-09-09T12:00:00.000Z'
    })).toBe('conflict');
    expect(conflict.db.query(`SELECT status, result_code FROM workspace_telegram_updates WHERE update_id = 'conflict-update'`).get())
      .toEqual({ status: 'ignored', result_code: 'binding_conflict' });
    expect(conflict.db.query(`SELECT status, consumed_update_id FROM workspace_telegram_bind_challenges WHERE id = 'challenge-conflict'`).get())
      .toEqual({ status: 'consumed', consumed_update_id: 'conflict-update' });
  });

  test('enqueues only trusted-address mail in the same durable outbox schema', async () => {
    const { db, d1 } = database();
    db.query(`INSERT INTO workspace_telegram_bindings
      (user_id, binding_id, state, telegram_user_id, telegram_chat_id, enabled, authorization_version, created_at, updated_at)
      VALUES ('user-1', 'binding-1', 'active', '42', '42', 1, 1, '2026-09-09T00:00:00.000Z', '2026-09-09T00:00:00.000Z')`).run();
    db.query(`INSERT INTO email_messages (id, "from", "to", subject, timestamp, snippet, raw_key, dedupe_key, owner_user_id, mail_address_id, recipient_status)
      VALUES ('email-1', 'sender@example.test', 'owner@example.test', 'Subject', '2026-09-09T12:00:00.000Z', 'Summary', 'raw/email-1', 'dedupe-1', 'user-1', 'address-1', 'managed')`).run();
    await d1.batch([insertTelegramDeliveryIfEligible(d1 as unknown as D1Database, {
      deliveryId: 'delivery-1', ownerUserId: 'user-1', emailMessageId: 'email-1',
      nextAttemptAt: '2026-09-09T12:00:00.000Z', now: '2026-09-09T12:00:00.000Z'
    })]);
    expect(db.query('SELECT owner_user_id, email_message_id, status FROM workspace_telegram_deliveries').all())
      .toEqual([{ owner_user_id: 'user-1', email_message_id: 'email-1', status: 'pending' }]);

    db.query(`INSERT INTO email_messages (id, "from", "to", subject, timestamp, raw_key, dedupe_key, owner_user_id)
      VALUES ('email-2', 'sender@example.test', 'profile@example.test', 'Untrusted', '2026-09-09T12:01:00.000Z', 'raw/email-2', 'dedupe-2', 'user-1')`).run();
    await d1.batch([insertTelegramDeliveryIfEligible(d1 as unknown as D1Database, {
      deliveryId: 'delivery-2', ownerUserId: 'user-1', emailMessageId: 'email-2',
      nextAttemptAt: '2026-09-09T12:01:00.000Z', now: '2026-09-09T12:01:00.000Z'
    })]);
    expect(db.query('SELECT COUNT(*) AS count FROM workspace_telegram_deliveries').get()).toEqual({ count: 1 });
  });

  test('claims, finalizes, and manually requeues an outbox row without changing ownership', async () => {
    const { db, d1 } = database();
    db.query(`INSERT INTO workspace_telegram_bindings
      (user_id, binding_id, state, telegram_user_id, telegram_chat_id, enabled, authorization_version, created_at, updated_at)
      VALUES ('user-1', 'binding-1', 'active', '42', '42', 1, 1, '2026-09-09T00:00:00.000Z', '2026-09-09T00:00:00.000Z')`).run();
    db.query(`INSERT INTO email_messages (id, "from", "to", subject, timestamp, snippet, raw_key, dedupe_key, owner_user_id, mail_address_id, recipient_status)
      VALUES ('email-1', 'sender@example.test', 'owner@example.test', 'Subject', '2026-09-09T12:00:00.000Z', 'Summary', 'raw/email-1', 'dedupe-1', 'user-1', 'address-1', 'managed')`).run();
    await d1.batch([insertTelegramDeliveryIfEligible(d1 as unknown as D1Database, {
      deliveryId: 'delivery-1', ownerUserId: 'user-1', emailMessageId: 'email-1',
      nextAttemptAt: '2026-09-09T12:00:00.000Z', now: '2026-09-09T12:00:00.000Z'
    })]);
    const claimed = await claimTelegramDelivery(d1 as unknown as D1Database, '2026-09-09T12:00:01.000Z', '2026-09-09T12:01:01.000Z');
    expect(claimed).toMatchObject({ id: 'delivery-1', telegram_chat_id: '42', attempts: 1 });
    if (!claimed) throw new Error('expected a claim');
    db.query(`UPDATE workspace_telegram_bindings SET privacy_mode = 1, summary_enabled = 1 WHERE user_id = 'user-1'`).run();
    expect(await markTelegramExternalStarted(d1 as unknown as D1Database, claimed.id, claimed.claim_token, '2026-09-09T12:00:02.000Z'))
      .toEqual({ privacyMode: true, summaryEnabled: false, aiSummaryEnabled: false });
    await markTelegramSent(d1 as unknown as D1Database, { deliveryId: claimed.id, claimToken: claimed.claim_token, messageId: '500' });
    expect(db.query(`SELECT status, telegram_message_id, attempts FROM workspace_telegram_deliveries WHERE id = 'delivery-1'`).get())
      .toEqual({ status: 'sent', telegram_message_id: '500', attempts: 1 });
    expect(await retryTelegramDelivery(d1 as unknown as D1Database, 'user-1', 'delivery-1')).toBe(false);
  });

  test('does not claim a pending row after it reaches its maximum attempts', async () => {
    const { db, d1 } = database();
    db.query(`INSERT INTO workspace_telegram_bindings
      (user_id, binding_id, state, telegram_user_id, telegram_chat_id, enabled, authorization_version, created_at, updated_at)
      VALUES ('user-1', 'binding-1', 'active', '42', '42', 1, 1, '2026-09-09T00:00:00.000Z', '2026-09-09T00:00:00.000Z')`).run();
    db.query(`INSERT INTO email_messages (id, "from", "to", subject, timestamp, snippet, raw_key, dedupe_key, owner_user_id)
      VALUES ('email-max', 'sender@example.test', 'owner@example.test', 'Subject', '2026-09-09T12:00:00.000Z', 'Summary', 'raw/email-max', 'dedupe-max', 'user-1')`).run();
    db.query(`INSERT INTO workspace_telegram_deliveries
      (id, owner_user_id, email_message_id, channel, binding_id, authorization_version, status, attempts, max_attempts, next_attempt_at, created_at, updated_at)
      VALUES ('delivery-max', 'user-1', 'email-max', 'telegram', 'binding-1', 1, 'failed', 5, 5,
        '2026-09-09T12:00:00.000Z', '2026-09-09T12:00:00.000Z', '2026-09-09T12:00:00.000Z')`).run();

    expect(await claimTelegramDelivery(d1 as unknown as D1Database, '2026-09-09T12:00:01.000Z', '2026-09-09T12:01:01.000Z')).toBeNull();
    expect(await retryTelegramDelivery(d1 as unknown as D1Database, 'user-1', 'delivery-max')).toBe(true);
    expect(db.query(`SELECT status, attempts FROM workspace_telegram_deliveries WHERE id = 'delivery-max'`).get())
      .toEqual({ status: 'pending', attempts: 0 });
  });

  test('keeps action limits durable and enables a candidate only through confirmation', async () => {
    const { db, d1 } = database();
    const first = await consumeTelegramActionLimit(d1 as unknown as D1Database, 'user-1', 'bind', 1_000, 60_000, 1);
    const second = await consumeTelegramActionLimit(d1 as unknown as D1Database, 'user-1', 'bind', 2_000, 60_000, 1);
    expect(first.allowed).toBe(true);
    expect(second.allowed).toBe(false);
    db.query(`INSERT INTO workspace_telegram_bindings
      (user_id, binding_id, state, telegram_user_id, telegram_chat_id, candidate_challenge_id, candidate_expires_at,
       enabled, authorization_version, created_at, updated_at)
      VALUES ('user-1', 'binding-1', 'candidate', '42', '42', 'challenge-1', '2999-01-01T00:00:00.000Z', 0, 1,
        '2026-09-09T00:00:00.000Z', '2026-09-09T00:00:00.000Z')`).run();
    expect(await activateTelegramBinding(d1 as unknown as D1Database, 'user-1')).toBe(true);
    expect((await updateTelegramSettings(d1 as unknown as D1Database, 'user-1', { enabled: true, privacyMode: true }))?.enabled).toBe(1);
    expect(db.query(`SELECT state, enabled, privacy_mode FROM workspace_telegram_bindings WHERE user_id = 'user-1'`).get())
      .toEqual({ state: 'active', enabled: 1, privacy_mode: 1 });
  });

  test('does not confirm an expired candidate', async () => {
    const { db, d1 } = database();
    db.query(`INSERT INTO workspace_telegram_bindings
      (user_id, binding_id, state, telegram_user_id, telegram_chat_id, candidate_expires_at, enabled, authorization_version, created_at, updated_at)
      VALUES ('user-1', 'binding-1', 'candidate', '42', '42', '2026-09-09T11:59:59.000Z', 0, 1, '2026-09-09T00:00:00.000Z', '2026-09-09T00:00:00.000Z')`).run();
    expect(await activateTelegramBinding(d1 as unknown as D1Database, 'user-1', '2026-09-09T12:00:00.000Z')).toBe(false);
    expect(db.query(`SELECT state, enabled FROM workspace_telegram_bindings WHERE user_id = 'user-1'`).get())
      .toEqual({ state: 'candidate', enabled: 0 });
  });

  test('revokes Telegram state and cancels unsent work when the account is deleted', () => {
    const { db } = database();
    db.query(`INSERT INTO workspace_telegram_bindings
      (user_id, binding_id, state, telegram_user_id, telegram_chat_id, enabled, authorization_version, created_at, updated_at)
      VALUES ('user-1', 'binding-delete', 'active', '42', '42', 1, 7, '2026-09-09T00:00:00.000Z', '2026-09-09T00:00:00.000Z')`).run();
    db.query(`INSERT INTO workspace_telegram_bind_challenges
      (id, owner_user_id, token_hash, status, expires_at, created_at, updated_at)
      VALUES ('challenge-delete', 'user-1', 'hash-delete', 'pending', '2999-01-01T00:00:00.000Z', '2026-09-09T00:00:00.000Z', '2026-09-09T00:00:00.000Z')`).run();
    db.query(`INSERT INTO email_messages (id, "from", "to", subject, timestamp, raw_key, dedupe_key, owner_user_id)
      VALUES ('email-delete', 'sender@example.test', 'owner@example.test', 'Subject', '2026-09-09T12:00:00.000Z', 'raw/email-delete', 'dedupe-delete', 'user-1')`).run();
    db.query(`INSERT INTO email_messages (id, "from", "to", subject, timestamp, raw_key, dedupe_key, owner_user_id)
      VALUES ('email-delete-2', 'sender@example.test', 'owner@example.test', 'Subject 2', '2026-09-09T12:01:00.000Z', 'raw/email-delete-2', 'dedupe-delete-2', 'user-1')`).run();
    db.query(`INSERT INTO workspace_telegram_deliveries
      (id, owner_user_id, email_message_id, channel, binding_id, authorization_version, status,
       next_attempt_at, created_at, updated_at)
      VALUES ('delivery-delete', 'user-1', 'email-delete', 'telegram', 'binding-delete', 7, 'pending',
        '2026-09-09T12:00:00.000Z', '2026-09-09T12:00:00.000Z', '2026-09-09T12:00:00.000Z')`).run();
    db.query(`INSERT INTO workspace_telegram_deliveries
      (id, owner_user_id, email_message_id, channel, binding_id, authorization_version, status,
       next_attempt_at, external_started, external_started_at, created_at, updated_at)
      VALUES ('delivery-started', 'user-1', 'email-delete-2', 'telegram', 'binding-delete', 7, 'processing',
        '2026-09-09T12:00:00.000Z', 1, '2026-09-09T12:00:00.000Z', '2026-09-09T12:00:00.000Z', '2026-09-09T12:00:00.000Z')`).run();
    db.query(`INSERT INTO workspace_telegram_delivery_limits (scope, next_allowed_at, updated_at)
      VALUES ('user:user-1', '2026-09-09T12:00:00.000Z', '2026-09-09T12:00:00.000Z'),
        ('chat:42', '2026-09-09T12:00:00.000Z', '2026-09-09T12:00:00.000Z')`).run();

    db.query(`DELETE FROM workspace_users WHERE id = 'user-1'`).run();

    expect(db.query(`SELECT state, enabled, telegram_chat_id, candidate_challenge_id, authorization_version
      FROM workspace_telegram_bindings WHERE user_id = 'user-1'`).get()).toEqual({
      state: 'revoked', enabled: 0, telegram_chat_id: null, candidate_challenge_id: null, authorization_version: 8
    });
    expect(db.query(`SELECT id, status FROM workspace_telegram_deliveries ORDER BY id`).all()).toEqual([
      { id: 'delivery-delete', status: 'cancelled' },
      { id: 'delivery-started', status: 'processing' }
    ]);
    expect(db.query(`SELECT status FROM workspace_telegram_bind_challenges WHERE id = 'challenge-delete'`).get()).toEqual({ status: 'replaced' });
    expect(db.query(`SELECT COUNT(*) AS count FROM workspace_telegram_delivery_limits`).get()).toEqual({ count: 0 });
  });

  test('expires candidate bindings and cancels their unsent deliveries during cleanup', async () => {
    const { db, d1 } = database();
    db.query(`INSERT INTO workspace_telegram_bindings
      (user_id, binding_id, state, telegram_user_id, telegram_chat_id, candidate_expires_at, enabled,
       authorization_version, created_at, updated_at)
      VALUES ('user-1', 'binding-expired', 'candidate', '42', '42', '2026-09-08T00:00:00.000Z', 0, 3,
        '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`).run();
    db.query(`INSERT INTO email_messages (id, "from", "to", subject, timestamp, raw_key, dedupe_key, owner_user_id)
      VALUES ('email-expired', 'sender@example.test', 'owner@example.test', 'Subject', '2026-09-08T00:00:00.000Z', 'raw/email-expired', 'dedupe-expired', 'user-1')`).run();
    db.query(`INSERT INTO workspace_telegram_deliveries
      (id, owner_user_id, email_message_id, channel, binding_id, authorization_version, status,
       next_attempt_at, created_at, updated_at)
      VALUES ('delivery-expired', 'user-1', 'email-expired', 'telegram', 'binding-expired', 3, 'pending',
        '2026-09-08T00:00:00.000Z', '2026-09-08T00:00:00.000Z', '2026-09-08T00:00:00.000Z')`).run();

    await expect(cleanupTelegramState(d1 as unknown as D1Database, '2026-09-09T00:00:00.000Z', 1)).resolves.toMatchObject({
      cancelledExpiredCandidates: 1,
      expiredCandidates: 1
    });
    expect(db.query(`SELECT state, enabled, telegram_chat_id, authorization_version FROM workspace_telegram_bindings WHERE user_id = 'user-1'`).get())
      .toEqual({ state: 'revoked', enabled: 0, telegram_chat_id: null, authorization_version: 4 });
    expect(db.query(`SELECT status FROM workspace_telegram_deliveries WHERE id = 'delivery-expired'`).get()).toEqual({ status: 'cancelled' });
  });

  test('expires and bounded-cleans retained Telegram state without removing unknown delivery reviews', async () => {
    const { db, d1 } = database();
    db.query(`INSERT INTO workspace_telegram_bind_challenges
      (id, owner_user_id, token_hash, status, expires_at, created_at, updated_at)
      VALUES ('challenge-old', 'user-1', 'hash-old', 'consumed', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`).run();
    db.query(`INSERT INTO workspace_telegram_bind_challenges
      (id, owner_user_id, token_hash, status, expires_at, created_at, updated_at)
      VALUES ('challenge-expired', 'user-1', 'hash-expired', 'pending', '2026-09-08T00:00:00.000Z', '2026-09-01T00:00:00.000Z', '2026-09-01T00:00:00.000Z')`).run();
    db.query(`INSERT INTO workspace_telegram_updates
      (update_id, processing_token, status, result_code, created_at, processed_at)
      VALUES ('update-old', 'processing-old', 'processed', 'bound', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`).run();
    db.query(`INSERT INTO workspace_telegram_deliveries
      (id, owner_user_id, email_message_id, channel, binding_id, authorization_version, status,
       next_attempt_at, completed_at, created_at, updated_at)
      VALUES ('delivery-old', 'user-1', 'email-old', 'telegram', 'binding-old', 1, 'sent',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`).run();
    db.query(`INSERT INTO workspace_telegram_deliveries
      (id, owner_user_id, email_message_id, channel, binding_id, authorization_version, status,
       next_attempt_at, completed_at, created_at, updated_at)
      VALUES ('delivery-unknown', 'user-1', 'email-unknown', 'telegram', 'binding-old', 1, 'unknown_delivery',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`).run();

    await expect(cleanupTelegramState(d1 as unknown as D1Database, '2026-09-09T00:00:00.000Z', 1)).resolves.toMatchObject({
      expiredChallenges: 1,
      deletedChallenges: 1,
      deletedUpdates: 1,
      deletedDeliveries: 1
    });
    expect(db.query(`SELECT status FROM workspace_telegram_bind_challenges WHERE id = 'challenge-expired'`).get()).toEqual({ status: 'expired' });
    expect(db.query(`SELECT status FROM workspace_telegram_deliveries WHERE id = 'delivery-unknown'`).get()).toEqual({ status: 'unknown_delivery' });
  });
});

test('Telegram history pages every owned record at a stable tied timestamp and rejects foreign scopes', async () => {
  const { db, d1 } = database();
  const time = '2026-09-09T00:00:00.000Z';
  for (let i = 0; i < 55; i++) {
    const id = `history-${String(i).padStart(3, '0')}`;
    db.query(`INSERT INTO email_messages (id, owner_user_id, "from", "to", "timestamp", raw_key) VALUES (?, 'user-1', 'sender@example.test', 'owner@example.test', ?, '')`).run(id, time);
    db.query(`INSERT INTO workspace_telegram_deliveries (id, owner_user_id, email_message_id, binding_id, authorization_version, status, next_attempt_at, created_at, updated_at) VALUES (?, 'user-1', ?, 'binding', 1, 'sent', ?, ?, ?)`).run(id, id, time, time, time);
  }
  const first = await listTelegramDeliveryPage(d1 as unknown as D1Database, 'user-1', 20);
  const next = await listTelegramDeliveryPage(d1 as unknown as D1Database, 'user-1', 20, first.nextCursor);
  const last = await listTelegramDeliveryPage(d1 as unknown as D1Database, 'user-1', 20, next.nextCursor);
  expect(first.deliveries).toHaveLength(20); expect(next.deliveries).toHaveLength(20); expect(last.deliveries).toHaveLength(15);
  expect(new Set([...first.deliveries, ...next.deliveries, ...last.deliveries].map((row) => row.id)).size).toBe(55);
  expect(last.nextCursor).toBeNull(); expect(last.hasMore).toBe(false);
  await expect(listTelegramDeliveryPage(d1 as unknown as D1Database, 'other-owner', 20, first.nextCursor)).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
  const { encodeListCursor } = await import('../workspace/list-cursor');
  const trashCursor = encodeListCursor({ scope: 'trash', owner: 'user-1', timestamp: time, id: 'id', kind: 'draft' });
  await expect(listTelegramDeliveryPage(d1 as unknown as D1Database, 'user-1', 20, trashCursor)).rejects.toMatchObject({ code: 'INVALID_CURSOR' });
  db.close();
});

test('AI generation reserves one attempt, preserves Telegram external state, and survives delivery reclaims', async () => {
  const { db, d1 } = database();
  db.exec(`INSERT INTO workspace_telegram_bindings
    (user_id, binding_id, state, telegram_user_id, telegram_chat_id, enabled, summary_enabled, ai_summary_enabled, created_at, updated_at)
    VALUES ('user-1', 'binding', 'active', '42', '42', 1, 1, 1, 'now', 'now');
    INSERT INTO email_messages (id, owner_user_id, "from", "to", timestamp, raw_key, recipient_status)
    VALUES ('mail', 'user-1', 'sender@example.test', 'owner@example.test', 'now', '', 'managed');`);
  await d1.batch([insertTelegramDeliveryIfEligible(d1 as unknown as D1Database, {
    deliveryId: 'delivery', ownerUserId: 'user-1', emailMessageId: 'mail', nextAttemptAt: '2026-01-01', now: '2026-01-01'
  })]);
  const claim = await claimTelegramDelivery(d1 as unknown as D1Database, '2026-01-02', '2026-01-03');
  expect(claim?.ai_summary_enabled).toBe(1);
  if (!claim) throw new Error('expected claim');
  expect(await isReservedTelegramAiAuthorized(d1 as unknown as D1Database, claim.id, claim.claim_token, '2026-01-02')).toBe(false);
  expect(await Promise.all([
    reserveTelegramAiAttempt(d1 as unknown as D1Database, claim.id, claim.claim_token, '2026-01-02'),
    reserveTelegramAiAttempt(d1 as unknown as D1Database, claim.id, claim.claim_token, '2026-01-02')
  ])).toEqual([true, false]);
  expect(db.query('SELECT ai_attempted, external_started FROM workspace_telegram_deliveries').get()).toEqual({ ai_attempted: 1, external_started: 0 });
  expect(await isReservedTelegramAiAuthorized(d1 as unknown as D1Database, claim.id, claim.claim_token, '2026-01-02')).toBe(true);
  const reclaimed = await claimTelegramDelivery(d1 as unknown as D1Database, '2026-01-04', '2026-01-05');
  expect(reclaimed?.ai_attempted).toBe(1);
  expect(await reserveTelegramAiAttempt(d1 as unknown as D1Database, claim.id, reclaimed!.claim_token, '2026-01-04')).toBe(false);
  expect(await markTelegramExternalStarted(d1 as unknown as D1Database, claim.id, claim.claim_token, '2026-01-04')).toBeNull();
  expect(await markTelegramExternalStarted(d1 as unknown as D1Database, claim.id, reclaimed!.claim_token, '2026-01-06')).toBeNull();
});

test.each(['blocked', 'quarantined'])('drops AI content at the final send gate when the mail becomes %s', async (state) => {
  const { db, d1 } = database();
  db.exec(`INSERT INTO workspace_telegram_bindings
    (user_id, binding_id, state, telegram_user_id, telegram_chat_id, enabled, summary_enabled, ai_summary_enabled, created_at, updated_at)
    VALUES ('user-1', 'binding', 'active', '42', '42', 1, 1, 1, 'now', 'now');
    INSERT INTO email_messages (id, owner_user_id, "from", "to", timestamp, raw_key, recipient_status)
    VALUES ('mail', 'user-1', 'Sender <sender@example.test>', 'owner@example.test', 'now', '', 'managed');`);
  await d1.batch([insertTelegramDeliveryIfEligible(d1 as unknown as D1Database, {
    deliveryId: 'delivery', ownerUserId: 'user-1', emailMessageId: 'mail', nextAttemptAt: '2026-01-01', now: '2026-01-01'
  })]);
  const claim = await claimTelegramDelivery(d1 as unknown as D1Database, '2026-01-02', '2026-01-03');
  if (state === 'blocked') db.exec("INSERT INTO blocked_senders VALUES ('user-1', 'sender@example.test', 'now')");
  else db.exec("INSERT INTO workspace_email_states (id,user_id,email_message_id,quarantined_at) VALUES ('state','user-1','mail','now')");
  expect(await markTelegramExternalStarted(d1 as unknown as D1Database, claim!.id, claim!.claim_token, '2026-01-02'))
    .toEqual({ privacyMode: false, summaryEnabled: true, aiSummaryEnabled: false });
});

test.each([{ summaryEnabled: false }, { privacyMode: true }])('concurrent partial Telegram settings cannot restore revoked AI consent: %j', async (other) => {
  const { db, d1 } = database();
  db.exec(`INSERT INTO workspace_telegram_bindings
    (user_id, binding_id, state, telegram_user_id, telegram_chat_id, enabled, summary_enabled, ai_summary_enabled, created_at, updated_at)
    VALUES ('user-1', 'binding', 'active', '42', '42', 1, 1, 1, 'now', 'now');`);
  await Promise.all([
    updateTelegramSettings(d1 as unknown as D1Database, 'user-1', { aiSummaryEnabled: false }),
    updateTelegramSettings(d1 as unknown as D1Database, 'user-1', other)
  ]);
  expect(db.query('SELECT enabled, privacy_mode, summary_enabled, ai_summary_enabled FROM workspace_telegram_bindings').get())
    .toEqual({ enabled: 1, privacy_mode: other.privacyMode ? 1 : 0, summary_enabled: other.summaryEnabled === false ? 0 : 1, ai_summary_enabled: 0 });
});

test('concurrent partial settings preserve notification disablement and cancel only unsent work', async () => {
  const { db, d1 } = database();
  db.exec(`INSERT INTO workspace_telegram_bindings
    (user_id, binding_id, state, telegram_user_id, telegram_chat_id, enabled, summary_enabled, ai_summary_enabled, created_at, updated_at)
    VALUES ('user-1', 'binding', 'active', '42', '42', 1, 1, 1, 'now', 'now');
    INSERT INTO workspace_telegram_deliveries
      (id, owner_user_id, email_message_id, binding_id, authorization_version, status, external_started, next_attempt_at, created_at, updated_at)
    VALUES ('pending', 'user-1', 'mail', 'binding', 1, 'pending', 0, 'now', 'now', 'now'),
      ('started', 'user-1', 'mail-2', 'binding', 1, 'processing', 1, 'now', 'now', 'now');`);
  await Promise.all([
    updateTelegramSettings(d1 as unknown as D1Database, 'user-1', { enabled: false }),
    updateTelegramSettings(d1 as unknown as D1Database, 'user-1', { privacyMode: true })
  ]);
  expect(db.query('SELECT enabled, privacy_mode, ai_summary_enabled FROM workspace_telegram_bindings').get())
    .toEqual({ enabled: 0, privacy_mode: 1, ai_summary_enabled: 1 });
  expect(db.query('SELECT id, status FROM workspace_telegram_deliveries ORDER BY id').all())
    .toEqual([{ id: 'pending', status: 'cancelled' }, { id: 'started', status: 'processing' }]);
});

function interactiveDatabase() {
  const { db, d1 } = database();
  db.exec(`
    PRAGMA foreign_keys = ON;
    INSERT INTO workspace_telegram_bindings
      (user_id, binding_id, state, telegram_user_id, telegram_chat_id, enabled, interaction_enabled, reply_enabled, created_at, updated_at)
    VALUES ('user-1', 'binding', 'active', '42', '42', 1, 1, 1, 'now', 'now');
    INSERT INTO email_messages (id, owner_user_id, "from", "to", timestamp, raw_key, recipient_status)
    VALUES ('mail', 'user-1', 'sender@example.test', 'owner@example.test', 'now', '', 'managed');
    INSERT INTO workspace_telegram_deliveries
      (id, owner_user_id, email_message_id, binding_id, authorization_version, status, claim_token, next_attempt_at, created_at, updated_at)
    VALUES ('delivery', 'user-1', 'mail', 'binding', 1, 'processing', 'claim', 'now', 'now', 'now');
    INSERT INTO workspace_telegram_interactions
      (id, owner_user_id, email_message_id, binding_id, authorization_version, interaction_version, bot_identity,
        telegram_user_id, telegram_chat_id, delivery_id, kind, state, payload, selected_slot, created_at, expires_at, updated_at)
    VALUES ('menu', 'user-1', 'mail', 'binding', 1, 1, 'bot', '42', '42', 'delivery', 'menu',
        'waiting_confirmation', '{}', NULL, 'now', 'later', 'now'),
      ('reply', 'user-1', 'mail', 'binding', 1, 1, 'bot', '42', '42', NULL, 'reply_confirm',
        'executing', '{"body":"Synthetic reply"}', 0, 'now', 'later', 'now');
  `);
  return { db, d1: d1 as unknown as D1Database };
}

test('finalizes an interactive notification and message link together under the claimed delivery', async () => {
  const { db, d1 } = interactiveDatabase();
  const input = {
    deliveryId: 'delivery', claimToken: 'claim', messageId: '100', botIdentity: 'bot', interactionVersion: 1, interactionId: 'menu'
  };
  await expect(markTelegramSent(d1, { ...input, claimToken: 'wrong' })).rejects.toThrow('TELEGRAM_DELIVERY_FINALIZE_FAILED');
  expect(db.query(`SELECT telegram_message_id FROM workspace_telegram_interactions WHERE id = 'menu'`).get())
    .toEqual({ telegram_message_id: null });
  await markTelegramSent(d1, input);
  expect(db.query(`SELECT status, telegram_message_id, bot_identity, interaction_version FROM workspace_telegram_deliveries`).get())
    .toEqual({ status: 'sent', telegram_message_id: '100', bot_identity: 'bot', interaction_version: 1 });
  expect(db.query(`SELECT telegram_message_id FROM workspace_telegram_interactions WHERE id = 'menu'`).get())
    .toEqual({ telegram_message_id: '100' });
});

test('revokes and clears pending actions atomically while preserving an executing submission for reconciliation', async () => {
  const { db, d1 } = interactiveDatabase();
  expect(await updateTelegramSettings(d1, 'user-1', { bindingId: 'binding', authorizationVersion: 1, privacyMode: true }))
    .toMatchObject({ interaction_version: 2, privacy_mode: 1, authorization_version: 1 });
  expect(db.query(`SELECT state, payload FROM workspace_telegram_interactions ORDER BY id`).all())
    .toEqual([{ state: 'cancelled', payload: null }, { state: 'executing', payload: '{"body":"Synthetic reply"}' }]);
  expect(await revokeTelegramBinding(d1, 'user-1')).toBe(true);
  expect(await findTelegramBinding(d1, 'user-1'))
    .toMatchObject({ interaction_enabled: 0, reply_enabled: 0, interaction_version: 3, authorization_version: 2 });
  db.query(`UPDATE workspace_telegram_bindings SET state = 'active', telegram_user_id = '44', telegram_chat_id = '44'`).run();
  expect(await updateTelegramSettings(d1, 'user-1', { bindingId: 'binding', authorizationVersion: 1, replyEnabled: true }))
    .toBeNull();
  expect(await findTelegramBinding(d1, 'user-1')).toMatchObject({ reply_enabled: 0, telegram_chat_id: '44' });
});

test('webhook setup persists an installation marker and changing it invalidates older authorization', async () => {
  const { db, d1 } = interactiveDatabase();
  expect(await readTelegramWebhookIdentity(d1, 'user-1')).toBeNull();
  await saveTelegramWebhookIdentity(d1, 'user-1', 'bot');
  await saveTelegramWebhookIdentity(d1, 'user-1', 'bot');
  expect(await findTelegramBinding(d1, 'user-1')).toMatchObject({ interaction_version: 1 });
  await saveTelegramWebhookIdentity(d1, 'user-1', 'new-bot');
  expect(await readTelegramWebhookIdentity(d1, 'user-1')).toBe('new-bot');
  expect(await findTelegramBinding(d1, 'user-1')).toMatchObject({ interaction_version: 2, reply_enabled: 1 });
  expect(db.query(`SELECT state, payload FROM workspace_telegram_interactions WHERE id = 'menu'`).get())
    .toEqual({ state: 'cancelled', payload: null });
  db.query(`DELETE FROM workspace_users WHERE id = 'user-1'`).run();
  expect(await readTelegramWebhookIdentity(d1, 'user-1')).toBeNull();
  expect(db.query('SELECT id FROM workspace_telegram_interactions').all()).toEqual([]);
});

test('interactive readiness rejects a missing revocation trigger without disabling legacy notifications', async () => {
  const { db, d1 } = interactiveDatabase();
  db.exec('DROP TRIGGER workspace_telegram_cancel_revoked_interactions');
  expect(await hasInteractiveTelegramTables(d1)).toBe(false);
  expect(await hasTelegramTables(d1)).toBe(true);
});

test('cascades state on message deletion and rejects ambiguous prompt reply targets', () => {
  const { db } = interactiveDatabase();
  const insertPrompt = db.query(`INSERT INTO workspace_telegram_interactions
    (id, owner_user_id, email_message_id, binding_id, authorization_version, interaction_version, bot_identity,
      telegram_user_id, telegram_chat_id, telegram_message_id, kind, state, created_at, expires_at, updated_at)
    VALUES (?, 'user-1', 'mail', 'binding', 1, 1, ?, '42', '42', '77', 'reply_input', 'waiting_input', 'now', 'later', 'now')`);
  insertPrompt.run('first', 'bot');
  expect(() => insertPrompt.run('duplicate', 'bot')).toThrow();
  insertPrompt.run('other-bot', 'bot-2');
  db.query('DELETE FROM email_messages WHERE id = ?').run('mail');
  expect(db.query('SELECT id FROM workspace_telegram_interactions').all()).toEqual([]);
});

test('schema 43 supports notification settings and the existing queue before applying 0044', async () => {
  const { db, d1: fixture } = database(true);
  const d1 = fixture as unknown as D1Database;
  db.exec(`
    INSERT INTO workspace_telegram_bindings
      (user_id, binding_id, state, telegram_user_id, telegram_chat_id, enabled, created_at, updated_at)
    VALUES ('user-1', 'binding', 'active', '42', '42', 1, 'now', 'now');
    INSERT INTO email_messages (id, owner_user_id, "from", "to", timestamp, raw_key, recipient_status)
    VALUES ('mail', 'user-1', 'sender@example.test', 'owner@example.test', 'now', '', 'managed');
  `);
  expect(await hasTelegramTables(d1)).toBe(true);
  expect(await hasInteractiveTelegramTables(d1)).toBe(false);
  expect(await updateTelegramSettings(d1, 'user-1', { summaryEnabled: true })).toMatchObject({ summary_enabled: 1 });
  await fixture.batch([insertTelegramDeliveryIfEligible(d1, {
    deliveryId: 'delivery', ownerUserId: 'user-1', emailMessageId: 'mail', nextAttemptAt: '2026-12-01', now: '2026-12-01'
  })]);
  const claim = await claimTelegramDelivery(d1, '2026-12-01', '2026-12-02');
  expect(claim).toMatchObject({ id: 'delivery', summary_enabled: 1 });
  if (!claim) throw new Error('Expected a legacy notification claim');
  await markTelegramSent(d1, { deliveryId: claim.id, claimToken: claim.claim_token, messageId: '100' });
  expect(db.query('SELECT status, telegram_message_id FROM workspace_telegram_deliveries').get())
    .toEqual({ status: 'sent', telegram_message_id: '100' });
});

test('a scoped prompt matches its exact message and only one claimant can consume it', async () => {
  const { db, d1 } = interactiveDatabase();
  db.exec(`
    INSERT INTO workspace_owner (singleton, user_id) VALUES (1, 'user-1');
    INSERT INTO email_messages (id, owner_user_id, "from", "to", timestamp, raw_key, recipient_status)
    VALUES ('other-mail', 'other-owner', 'sender@example.test', 'other@example.test', 'now', '', 'managed');
  `);
  await saveTelegramWebhookIdentity(d1, 'user-1', 'bot');
  const binding = await findTelegramBinding(d1, 'user-1');
  if (!binding) throw new Error('Expected test binding');
  const scope = telegramInteractionScope(binding, 'bot');
  if (!scope) throw new Error('Expected interaction scope');
  expect(await isTelegramInteractionAuthorized(d1, scope, 'reply')).toBe(true);
  expect(await isTelegramInteractionAuthorized(d1, { ...scope, botIdentity: 'another' }, 'reply')).toBe(false);
  expect(await isTelegramInteractionAuthorized(d1, { ...scope, chatId: '44' }, 'reply')).toBe(false);
  expect(await isTelegramInteractionAuthorized(d1, scope, 'body')).toBe(false);
  expect(await createTelegramInteraction(d1, scope, { emailId: 'other-mail', kind: 'reply_input' })).toBeNull();

  const id = await createTelegramInteraction(d1, scope, { emailId: 'mail', kind: 'reply_input', payload: { draft: 'Synthetic' } });
  if (!id) throw new Error('Expected persisted input');
  await attachTelegramInteractionMessage(d1, id, '61');
  expect(await getTelegramReplyPrompt(d1, scope, '60')).toBeNull();
  expect(await getTelegramInteraction(d1, { ...scope, userId: '44' }, id, '61')).toBeNull();
  const prompt = await getTelegramReplyPrompt(d1, scope, '61');
  if (!prompt) throw new Error('Expected the exact scoped input');
  expect(prompt).toMatchObject({ id, state: 'waiting_input', email_message_id: 'mail' });
  expect(await Promise.all([
    claimTelegramInteraction(d1, scope, prompt, null, 'reply'),
    claimTelegramInteraction(d1, scope, prompt, null, 'reply')
  ])).toEqual([true, false]);
  await finishTelegramInteraction(d1, id, 'completed');
  expect(await getTelegramInteraction(d1, scope, id, '61')).toMatchObject({ state: 'completed', payload: null });
});

test('stale executions retain an unknown snapshot briefly, while expiry removes awaiting input', async () => {
  const { db, d1 } = interactiveDatabase();
  db.exec(`
    INSERT INTO workspace_telegram_interactions
      (id, owner_user_id, email_message_id, binding_id, authorization_version, interaction_version, bot_identity,
        telegram_user_id, telegram_chat_id, kind, state, payload, selected_slot, created_at, expires_at, updated_at)
    SELECT 'edit', owner_user_id, email_message_id, binding_id, authorization_version, interaction_version, bot_identity,
      telegram_user_id, telegram_chat_id, kind, state, payload, 1, created_at, expires_at, updated_at
    FROM workspace_telegram_interactions WHERE id = 'reply';
    UPDATE workspace_telegram_interactions
    SET updated_at = '2026-12-01T00:00:00.000Z', expires_at = '2026-12-01T00:30:00.000Z';
  `);
  await cleanupTelegramInteractions(d1, '2026-12-01T01:00:00.000Z');
  expect(db.query('SELECT id, state, payload FROM workspace_telegram_interactions ORDER BY id').all()).toEqual([
    { id: 'edit', state: 'unknown', payload: null },
    { id: 'menu', state: 'expired', payload: null },
    { id: 'reply', state: 'unknown', payload: '{"body":"Synthetic reply"}' }
  ]);
  await cleanupTelegramInteractions(d1, '2026-12-02T02:00:00.000Z');
  expect(db.query('SELECT id FROM workspace_telegram_interactions').all()).toEqual([]);
});

test('an interrupted edit can reopen or cancel until expiry but cannot send the old snapshot', async () => {
  const { db, d1 } = interactiveDatabase();
  db.exec("INSERT INTO workspace_owner (singleton, user_id) VALUES (1, 'user-1')");
  await saveTelegramWebhookIdentity(d1, 'user-1', 'bot');
  const now = Date.now();
  const expiresAt = new Date(now + 60_000).toISOString();
  db.query(`UPDATE workspace_telegram_interactions
    SET selected_slot = 1, telegram_message_id = '303', updated_at = ?, expires_at = ? WHERE id = 'reply'`)
    .run(new Date(now - 180_000).toISOString(), expiresAt);
  const binding = await findTelegramBinding(d1, 'user-1');
  const scope = binding && telegramInteractionScope(binding, 'bot');
  if (!scope) throw new Error('Expected interaction scope');
  await cleanupTelegramInteractions(d1, new Date(now).toISOString());
  const row = await getTelegramInteraction(d1, scope, 'reply', '303');
  expect(row).toMatchObject({ state: 'failed', expires_at: expiresAt, payload: '{"body":"Synthetic reply"}' });
  expect(await claimTelegramInteraction(d1, scope, row!, 0, 'reply')).toBe(false);
  expect(await claimTelegramInteraction(d1, scope, row!, 2, 'reply')).toBe(true);
});

test('notification replies reject stale telegram message links across authorization revisions', async () => {
  const { db, d1 } = interactiveDatabase();
  db.exec("INSERT INTO workspace_owner (singleton, user_id) VALUES (1, 'user-1')");
  await saveTelegramWebhookIdentity(d1, 'user-1', 'bot');
  await markTelegramSent(d1, { deliveryId: 'delivery', claimToken: 'claim', messageId: '101', botIdentity: 'bot', interactionVersion: 1 });
  const binding = await findTelegramBinding(d1, 'user-1');
  if (!binding) throw new Error('Expected the receipt binding');
  const scope = telegramInteractionScope(binding, 'bot');
  if (!scope) throw new Error('Expected the receipt scope');
  expect(await getTelegramReplyDelivery(d1, scope, '101')).toBe('mail');
  expect(await getTelegramReplyDelivery(d1, { ...scope, interactionVersion: 2 }, '101')).toBeNull();
  expect(await getTelegramReplyDelivery(d1, { ...scope, botIdentity: 'another' }, '101')).toBeNull();
  expect(await getTelegramReplyDelivery(d1, { ...scope, ownerId: 'other-owner' }, '101')).toBeNull();
  const updated = await updateTelegramSettings(d1, 'user-1', { replyEnabled: false });
  expect(updated).toMatchObject({ interaction_version: 2 });
  expect(await isTelegramInteractionAuthorized(d1, scope, 'reply')).toBe(false);
});

test('the final external-start gate reads the current interaction revision with the delivery claim', async () => {
  const { db, d1 } = interactiveDatabase();
  db.exec("UPDATE workspace_telegram_deliveries SET lease_expires_at = '2026-12-02T00:00:00.000Z'");
  await updateTelegramSettings(d1, 'user-1', { replyEnabled: false });
  expect(await markTelegramExternalStarted(d1, 'delivery', 'claim', '2026-12-01T00:00:00.000Z', true))
    .toEqual({ privacyMode: false, summaryEnabled: false, aiSummaryEnabled: false, interactionVersion: 2 });
});

test('the same authorization probe rejects active-binding disclosure of deleted or quarantined mail', async () => {
  const { db, d1 } = interactiveDatabase();
  db.exec("INSERT INTO workspace_owner (singleton, user_id) VALUES (1, 'user-1')");
  await saveTelegramWebhookIdentity(d1, 'user-1', 'bot');
  const binding = await findTelegramBinding(d1, 'user-1');
  const scope = binding && telegramInteractionScope(binding, 'bot');
  if (!scope) throw new Error('Expected interaction scope');
  expect(await isTelegramInteractionAuthorized(d1, scope, 'reply', 'mail')).toBe(true);
  db.exec(`
    INSERT INTO workspace_email_states (id, user_id, email_message_id, deleted_at)
    VALUES ('state', 'user-1', 'mail', 'deleted');
  `);
  expect(await isTelegramInteractionAuthorized(d1, scope, 'reply', 'mail')).toBe(false);
  db.exec("UPDATE workspace_email_states SET deleted_at = NULL, quarantined_at = 'quarantined'");
  expect(await isTelegramInteractionAuthorized(d1, scope, 'reply', 'mail')).toBe(false);
  expect(await isTelegramInteractionAuthorized(d1, scope, 'reply')).toBe(true);
});
