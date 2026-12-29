import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import { FakeOutboundGateway, MAX_OUTBOUND_ATTACHMENT_BYTES, OutboundGatewayError } from '$lib/server/outbound/gateway';
import { recordAcceptedResponseOnWebhookReceipt } from '$lib/server/db/deliveries';
import { retryWorkspaceMessageDelivery, sendWorkspaceMessage } from './outbound';
import { applyResendDeliveryWebhook, getWorkspaceMessageDeliveryDetail, reconcileDeferredResendEvents } from './delivery';
import { saveWorkspaceDraft, DraftBodyReloadRequiredError, DraftConflictError } from './draft';
import type { WorkspaceSession } from './shared';
import { createMailLabel, setMailMessageLabel } from '$lib/server/db/labels';
import { toInboundMessageId } from '$lib/domain/mail';
import { getTelegramReplyMetadata, getTelegramReplySubmission, prepareTelegramReply, sendTelegramReply, TelegramReplyError } from '$lib/server/telegram/reply';

import { POST as telegramWebhook } from '../../../routes/api/webhooks/telegram/+server';
import { saveTelegramWebhookIdentity } from '$lib/server/db/telegram';
import { resolveTelegramConfig, resolveTelegramInteractionIdentity } from '$lib/server/telegram/config';
import { dispatchTelegramOutbox } from '$lib/server/telegram/dispatcher';

class TestStatement {
  private values: SQLQueryBindings[] = [];
  constructor(private readonly database: Database, private readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values as SQLQueryBindings[]; return this as unknown as D1PreparedStatement; }
  async first<T>() { return (this.database.query(this.sql).get(...this.values) as T | null) ?? null; }
  async all<T>() { return { success: true, results: this.database.query(this.sql).all(...this.values) as T[] }; }
  execute() {
    const query = this.database.query(this.sql);
    if (/^\s*(?:SELECT|WITH)\b|\bRETURNING id\b/iu.test(this.sql)) return { success: true, results: query.all(...this.values) };
    const result = query.run(...this.values);
    return { success: true, results: [], meta: { changes: result.changes } };
  }
  async run() { return this.execute(); }
}

class TestD1 {
  beforePrepare?: (sql: string) => void;
  beforeBatch?: () => Promise<void>;
  afterBatch?: () => void;
  constructor(readonly database: Database) {}
  prepare(sql: string) {
    this.beforePrepare?.(sql);
    return new TestStatement(this.database, sql) as unknown as D1PreparedStatement;
  }
  async batch(statements: D1PreparedStatement[]) {
    if (this.beforeBatch) await this.beforeBatch();
    const results = this.database.transaction(() =>
      statements.map((statement) => (statement as unknown as TestStatement).execute()))();
    this.afterBatch?.();
    return results;
  }
}

class TestBucket {
  readonly objects = new Map<string, Uint8Array>();
  async put(key: string, value: Uint8Array) { this.objects.set(key, new Uint8Array(value)); }
  async get(key: string) {
    const value = this.objects.get(key);
    if (!value) return null;
    return {
      size: value.byteLength,
      arrayBuffer: async () => value.slice().buffer
    } as unknown as R2ObjectBody;
  }
  async delete(key: string) { this.objects.delete(key); }
}

const setup = () => {
  const database = new Database(':memory:');
  database.exec(readFileSync(new URL('../../../../schema.sql', import.meta.url), 'utf8'));
  database.query(`INSERT INTO workspace_schema_metadata (schema_name, schema_version, updated_at)
    VALUES ('flaremail', ?, '2026-08-19T00:00:00.000Z')`).run(52);
  database.query(`INSERT INTO workspace_users
    (id, login_email, name, role, email, company, location, timezone, forwarding_enabled, signature, incoming_sequence)
    VALUES ('user-1', 'owner@example.test', 'Owner', 'Owner', 'owner@example.test', '', '', 'UTC', 0, '-- Owner', 0)`).run();
  const senderCheckAt = new Date().toISOString();
  database.query(`INSERT INTO mail_domains (
      id, owner_user_id, domain_name, cloudflare_zone_id, worker_name, enabled,
      resend_status, resend_sending_status, resend_checked_at
    ) VALUES ('domain-1', 'user-1', 'example.test', 'zone-1', 'flaremail', 1, 'verified', 'enabled', ?)`)
    .run(senderCheckAt);
  database.query(`INSERT INTO mail_addresses (
      id, owner_user_id, domain_id, email, local_part, display_name, signature,
      receive_enabled, send_enabled, lifecycle_status, routing_state, routing_owner, is_default_sender
    ) VALUES ('address-1', 'user-1', 'domain-1', 'mail@example.test', 'mail', 'FlareMail', '-- Owner',
      1, 1, 'active', 'active', 'flaremail', 1)`)
    .run();
  database.query(`INSERT INTO workspace_sessions (id, user_id) VALUES ('session-1', 'user-1')`).run();
  const DB = new TestD1(database) as unknown as D1Database;
  const BUCKET = new TestBucket() as unknown as R2Bucket;
  const env = {
    DB,
    BUCKET,
    APP_ENV: 'test',
    ALLOW_FAKE_SERVICES: 'true',
    OUTBOUND_PROVIDER: 'fake',
    OUTBOUND_FROM_EMAIL: 'mail@example.test',
    OUTBOUND_FROM_NAME: 'FlareMail'
  } as const;
  const session: WorkspaceSession = {
    id: 'session-1', userId: 'user-1', profile: { name: 'Owner', role: 'Owner', email: 'owner@example.test',
      company: '', location: '', timezone: 'UTC', forwardingEnabled: false, signature: '-- Owner' },
    mailbox: { inbox: [], sent: [], drafts: [] }, incomingSequence: 0,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), storage: 'd1'
  };
  return { database, env, session };
};

function setupTelegramReply() {
  const fixture = setup();
  const { database } = fixture;
  const now = new Date().toISOString();
  database.query(`INSERT INTO mail_domains (id, owner_user_id, domain_name, cloudflare_zone_id, worker_name, enabled,
    resend_status, resend_sending_status, resend_checked_at)
    VALUES ('second-domain', 'user-1', 'second.test', 'second-zone', 'flaremail', 1, 'verified', 'enabled', ?)`)
    .run(now);
  database.query(`INSERT INTO mail_addresses (id, owner_user_id, domain_id, email, local_part, display_name, signature,
    receive_enabled, send_enabled, lifecycle_status, routing_state, routing_owner, is_default_sender)
    VALUES ('alias', 'user-1', 'second-domain', 'alias@second.test', 'alias', 'Alias', '-- Alias', 1, 1, 'active', 'active', 'flaremail', 0)`)
    .run();
  database.query(`INSERT INTO email_messages (id, owner_user_id, "from", "to", subject, "timestamp", raw_key,
    message_id, in_reply_to, "references", mail_domain_id, mail_address_id, recipient_status, reply_to_json, to_json, cc_json)
    VALUES ('telegram-inbound', 'user-1', 'Display Name <sender@example.test>', 'alias@second.test', 'Re: Schedule', ?, 'synthetic.eml',
      '<latest@example.test>', '<root@example.test>', '<root@example.test>', 'second-domain', 'alias', 'managed',
      '[{"name":"Reply contact","email":"reply-to@example.test"}]', '[{"name":"Visible","email":"visible@example.test"}]',
      '[{"name":"Other","email":"other@example.test"}]')`).run(now);
  return { ...fixture, messageId: toInboundMessageId('telegram-inbound') };
}

const allowTelegramReply = async () => {};

describe('Telegram reply submission', () => {
  test('previews and submits the exact body, envelope identity and RFC reply fields once', async () => {
    const { env, session, database, messageId } = setupTelegramReply();
    const snapshot = await prepareTelegramReply(env, session, messageId, '  Synthetic reply.  ');
    expect(await getTelegramReplyMetadata(env, session, messageId)).toEqual({
      senderEmail: 'alias@second.test', recipientEmail: 'reply-to@example.test', subject: 'Re: Schedule'
    });
    expect(snapshot).toMatchObject({
      body: '  Synthetic reply.  ', previewBody: 'Synthetic reply.\n\n-- Alias'
    });
    const gateway = new FakeOutboundGateway({ providerMessageId: 're_telegram_reply' });
    const results = await Promise.all([
      sendTelegramReply(env, session, messageId, snapshot, 'confirmation-1', allowTelegramReply, gateway),
      sendTelegramReply(env, session, messageId, snapshot, 'confirmation-1', allowTelegramReply, gateway)
    ]);
    expect(results[0].messageId).toBe(results[1].messageId);
    expect(gateway.sent).toHaveLength(1);
    expect(gateway.sent[0]).toMatchObject({
      from: 'Alias <alias@second.test>', to: ['Reply contact <reply-to@example.test>'], subject: 'Re: Schedule',
      text: snapshot.previewBody, idempotencyKey: 'flaremail:send:user-1:telegram:confirmation-1',
      headers: { 'In-Reply-To': '<latest@example.test>', References: '<root@example.test> <latest@example.test>' }
    });
    expect(gateway.sent[0].cc).toBeUndefined();
    expect(gateway.sent[0].bcc).toBeUndefined();
    expect(database.query('SELECT folder, thread_key FROM workspace_messages').get()).toEqual({ folder: 'sent', thread_key: 'rfc:root@example.test' });
    expect(await getTelegramReplySubmission(env, session, 'confirmation-1')).toEqual({ state: 'submitted', messageId: results[0].messageId });
    await applyResendDeliveryWebhook(env, 'telegram-delivered', {
      type: 'email.delivered', created_at: new Date().toISOString(), data: { email_id: 're_telegram_reply' }
    });
    expect(await getTelegramReplySubmission(env, session, 'confirmation-1')).toEqual({ state: 'delivered', messageId: results[0].messageId });
  });

  test('rejects an unavailable target, a changed signature, and a disabled historical sender', async () => {
    const { env, session, database, messageId } = setupTelegramReply();
    const gateway = new FakeOutboundGateway();
    const snapshot = await prepareTelegramReply(env, session, messageId, 'Synthetic reply.');
    await expect(prepareTelegramReply(env, { ...session, userId: 'another-owner' }, messageId, 'Synthetic reply.'))
      .rejects.toMatchObject({ code: 'message_unavailable' });
    database.query("UPDATE mail_addresses SET signature = '-- Changed signature' WHERE id = 'alias'").run();
    await expect(sendTelegramReply(env, session, messageId, snapshot, 'signature-change', allowTelegramReply, gateway))
      .rejects.toMatchObject({ code: 'snapshot_changed' });
    database.query("UPDATE mail_addresses SET send_enabled = 0 WHERE id = 'alias'").run();
    await expect(sendTelegramReply(env, session, messageId, snapshot, 'disabled-sender', allowTelegramReply, gateway))
      .rejects.toMatchObject({ code: 'sender_unavailable' });
    database.query("INSERT INTO workspace_email_states (id, user_id, email_message_id, quarantined_at) VALUES ('state', 'user-1', 'telegram-inbound', ?)")
      .run(new Date().toISOString());
    await expect(getTelegramReplyMetadata(env, session, messageId)).rejects.toMatchObject({ code: 'message_unavailable' });
    expect(gateway.sent).toHaveLength(0);
    expect(database.query('SELECT COUNT(*) AS count FROM workspace_messages').get()).toEqual({ count: 0 });
  });

  test('uses the stored managed identity for plus-tag mail and rejects an unrelated envelope address', async () => {
    const { env, session, database, messageId } = setupTelegramReply();
    database.query('UPDATE email_messages SET "to" = ? WHERE id = ?').run('alias+notes@second.test', 'telegram-inbound');
    expect(await getTelegramReplyMetadata(env, session, messageId)).toMatchObject({ senderEmail: 'alias@second.test' });
    database.query('UPDATE email_messages SET "to" = ? WHERE id = ?').run('alias+notes@example.test', 'telegram-inbound');
    await expect(getTelegramReplyMetadata(env, session, messageId)).rejects.toMatchObject({ code: 'sender_unavailable' });
  });

  test('checks revocation after the exact attempt is persisted and before entering the transport', async () => {
    const { env, session, messageId } = setupTelegramReply();
    const gateway = new FakeOutboundGateway();
    const snapshot = await prepareTelegramReply(env, session, messageId, 'Synthetic reply.');
    const assertAuthorized = async () => {
      if (await getTelegramReplySubmission(env, session, 'revoked')) throw new TelegramReplyError('snapshot_changed');
    };
    await expect(sendTelegramReply(env, session, messageId, snapshot, 'revoked', assertAuthorized, gateway))
      .rejects.toMatchObject({ code: 'snapshot_changed' });
    expect(gateway.sent).toHaveLength(0);
    expect(await getTelegramReplySubmission(env, session, 'revoked')).toMatchObject({ state: 'failed' });
  });

  test('reports the unavailable provider before any persisted submission exists', async () => {
    const { env, session, messageId } = setupTelegramReply();
    const snapshot = await prepareTelegramReply(env, session, messageId, 'Synthetic reply.');
    const unconfigured = { ...env, OUTBOUND_PROVIDER: undefined };
    await expect(sendTelegramReply(unconfigured, session, messageId, snapshot, 'no-provider', allowTelegramReply))
      .rejects.toMatchObject({ code: 'submission_unavailable' });
    expect(await getTelegramReplySubmission(env, session, 'no-provider')).toBeNull();
  });

  test('keeps the provider receipt when permission is revoked during the request', async () => {
    const { env, session, messageId } = setupTelegramReply();
    const gateway = new FakeOutboundGateway();
    const snapshot = await prepareTelegramReply(env, session, messageId, 'Synthetic reply.');
    let allowed = true;
    const assertAuthorized = async () => {
      if (!allowed) throw new TelegramReplyError('snapshot_changed');
    };
    const result = await sendTelegramReply(env, session, messageId, snapshot, 'revoked-in-flight', assertAuthorized, {
      async send(input) {
        expect(await getTelegramReplySubmission(env, session, 'revoked-in-flight')).toMatchObject({ state: 'submitting' });
        allowed = false;
        return gateway.send(input);
      }
    });
    expect(result.state).toBe('submitted');
    await expect(sendTelegramReply(env, session, messageId, snapshot, 'revoked-in-flight', assertAuthorized, gateway))
      .rejects.toMatchObject({ code: 'snapshot_changed' });
    expect(gateway.sent).toHaveLength(1);
    expect(await getTelegramReplySubmission(env, session, 'revoked-in-flight')).toEqual(result);
  });

  test.each(['timeout', 'acceptance_write'] as const)('keeps the same request after %s', async (failure) => {
    const { env, session, messageId } = setupTelegramReply();
    const d1 = env.DB as unknown as TestD1;
    const snapshot = await prepareTelegramReply(env, session, messageId, 'Synthetic reply.');
    const first = new FakeOutboundGateway(failure === 'timeout'
      ? { error: new OutboundGatewayError('timeout', 'Synthetic timeout.') }
      : { providerMessageId: 're_accepted_before_write_failure' });
    const result = await sendTelegramReply(env, session, messageId, snapshot, 'uncertain', allowTelegramReply, {
      async send(input) {
        const response = await first.send(input);
        d1.beforePrepare = (sql) => {
          if (!sql.includes('ON CONFLICT(message_id) DO UPDATE SET status')) return;
          d1.beforePrepare = undefined;
          throw new Error('Synthetic acceptance write failure.');
        };
        return response;
      }
    });
    expect(result.state).toBe('unknown');
    const replay = new FakeOutboundGateway({ providerMessageId: 're_accepted_before_write_failure' });
    expect(await sendTelegramReply(env, session, messageId, snapshot, 'uncertain', allowTelegramReply, replay)).toEqual(result);
    expect(replay.sent).toHaveLength(0);
    await retryWorkspaceMessageDelivery(env, session, result.messageId, { gateway: replay });
    expect(replay.sent).toEqual(first.sent);
    expect(await getTelegramReplySubmission(env, session, 'uncertain')).toEqual({ ...result, state: 'submitted' });
  });

  test('preserves acceptance when D1 commits but the acceptance transaction acknowledgement is lost', async () => {
    const { env, session, messageId } = setupTelegramReply();
    const d1 = env.DB as unknown as TestD1;
    const gateway = new FakeOutboundGateway();
    const snapshot = await prepareTelegramReply(env, session, messageId, 'Synthetic reply.');
    const result = await sendTelegramReply(env, session, messageId, snapshot, 'missing-d1-ack', allowTelegramReply, {
      async send(input) {
        const response = await gateway.send(input);
        d1.afterBatch = () => {
          d1.afterBatch = undefined;
          throw new Error('Synthetic acknowledgement loss.');
        };
        return response;
      }
    });
    expect(result.state).toBe('submitted');
    expect(await getTelegramReplySubmission(env, session, 'missing-d1-ack')).toEqual(result);
    expect(gateway.sent).toHaveLength(1);
  });
});

describe('outbound workspace persistence', () => {
  test.each([53,54,55,56])('schema %i disables direct/legacy retry before rate limits, storage mutation or provider dispatch',async(schema)=>{
    const {env,database,session}=setup();
    const msg={toEmail:'alice@example.net',subject:'Old send',body:'Synthetic'};
    // Preserve ordinary schema52 direct send and an old receipt.
    const old=await sendWorkspaceMessage(env,session,msg,{requestId:'old-synthetic',gateway:new FakeOutboundGateway()});
    database.query('UPDATE workspace_schema_metadata SET schema_version=?').run(schema);
    const snapshot=()=>[...['workspace_drafts','workspace_messages','workspace_delivery_statuses','workspace_delivery_attempts',
      'workspace_outbound_rate_limits','workspace_outbound_receipts','workspace_real_send_intents','workspace_real_send_results']
      .map(t=>database.query('SELECT * FROM '+t+' ORDER BY rowid').all())];
    const before=snapshot();let calls=0;
    const gateway={async send(){calls++;throw Error('no provider');}};
    await expect(sendWorkspaceMessage(env,session,msg,{requestId:'new-synthetic',gateway})).rejects.toMatchObject({code:'LEGACY_SEND_UNAVAILABLE'});
    await expect(retryWorkspaceMessageDelivery(env,session,old.message.id,{gateway})).rejects.toMatchObject({code:'LEGACY_SEND_UNAVAILABLE'});
    expect(snapshot()).toEqual(before);expect(calls).toBe(0);
    expect(await getWorkspaceMessageDeliveryDetail(env,session,old.message.id)).toMatchObject({status:'submitted'});
    database.close();
  });

  test('legacy send rejects reserved real and confirmed request key namespaces on older compatible schema',async()=>{
    const {env,database,session}=setup();let calls=0;
    for(const key of ['real-v1.12345678-1234-4abc-8abc-123456789abc','confirmed-v1.synthetic',
      'flaremail:confirmed:real-v1.synthetic',' REAL-V1.synthetic ']){
      await expect(sendWorkspaceMessage(env,session,{toEmail:'friend@example.test',subject:'Reserved key',body:'Body'},
        {requestId:key,gateway:{async send(){calls++;throw Error('no provider');}}})).rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'});
    }
    expect(calls).toBe(0);expect(database.query('SELECT count(*) n FROM workspace_outbound_rate_limits').get()).toEqual({n:0});
    expect(database.query('SELECT count(*) n FROM workspace_messages').get()).toEqual({n:0});
    database.close();
  });

  test.each([53,54,55,56])('legacy claim batch rejects concurrent upgrade to %i before persisted Sent or attempt',async(schema)=>{
    const {env,database,session}=setup(),d1=env.DB as unknown as TestD1;
    d1.beforeBatch=async()=>{d1.beforeBatch=undefined;database.query('UPDATE workspace_schema_metadata SET schema_version=?').run(schema);};
    let calls=0;
    await expect(sendWorkspaceMessage(env,session,{toEmail:'friend@example.test',subject:'Migration race',body:'Body'},
      {requestId:'migration-race',gateway:{async send(){calls++;throw Error('no provider');}}})).rejects.toThrow();
    expect(calls).toBe(0);expect(database.query('SELECT count(*) n FROM workspace_delivery_attempts').get()).toEqual({n:0});
    expect(database.query('SELECT count(*) n FROM workspace_messages').get()).toEqual({n:0});
    database.close();
  });

  test('queues early events in the acceptance transaction when inline replay fails', async () => {
    const { env, database, session } = setup();
    const d1 = env.DB as unknown as TestD1;
    const gateway = new FakeOutboundGateway({ providerMessageId: 're_early' });
    const sent = await sendWorkspaceMessage(env, session, { toEmail: 'alice@example.net', subject: 'Early event', body: 'Body' }, {
      requestId: 'early-event',
      gateway: {
        async send(input) {
          await applyResendDeliveryWebhook(env, 'early-delivered', {
            type: 'email.delivered', created_at: new Date().toISOString(), data: { email_id: 're_early' }
          });
          d1.beforePrepare = (sql) => {
            if (sql.includes('AS was_deferred') && sql.includes('WHERE provider_message_id = ?')) throw new Error('transient read failure');
          };
          return gateway.send(input);
        }
      }
    });
    d1.beforePrepare = undefined;
    await reconcileDeferredResendEvents(env);
    expect(await getWorkspaceMessageDeliveryDetail(env, session, sent.message.id)).toMatchObject({ status: 'delivered' });
    database.close();
  });

  test('an older completion records its attempt without overwriting the newer outcome', async () => {
    const { env, database, session } = setup();
    const address = { toEmail: 'alice@example.net', subject: 'Overlapping retries', body: 'Body' };
    const initial = new FakeOutboundGateway({ error: new OutboundGatewayError('network_unknown', 'unknown outcome') });
    const sent = await sendWorkspaceMessage(env, session, address, { requestId: 'overlapping-retry', gateway: initial });
    const original = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const older = retryWorkspaceMessageDelivery(env, session, sent.message.id, { gateway: {
      async send() {
        original.resolve();
        await resume.promise;
        throw new OutboundGatewayError('network_unknown', 'older timeout');
      }
    } });
    await original.promise;
    try {
      const newer = await retryWorkspaceMessageDelivery(env, session, sent.message.id, { gateway:
        new FakeOutboundGateway({ error: new OutboundGatewayError('rate_limited', 'newer throttle') })
      });
      expect(newer?.message).toMatchObject({
        deliveryStatus: 'delayed', deliveryAttempts: 3, deliveryIdempotencyKey: expect.any(String),
        deliveryAttemptStartedAt: expect.any(String)
      });
    } finally {
      resume.resolve();
      await older;
    }
    expect(database.query('SELECT status, attempts FROM workspace_delivery_statuses WHERE message_id = ?').get(sent.message.id))
      .toEqual({ status: 'delayed', attempts: 3 });
    expect(database.query('SELECT result_kind FROM workspace_outbound_receipts WHERE message_id = ?').get(sent.message.id))
      .toEqual({ result_kind: 'rate_limited' });
    expect(database.query('SELECT error FROM workspace_delivery_attempts WHERE message_id = ? AND attempt_number = 2').get(sent.message.id))
      .toEqual({ error: 'older timeout' });
    database.close();
  });

  test.each([-1, 1])('applies the queued terminal outcome before a live conflict offset by %s second', async (offset) => {
    const { env, database, session } = setup();
    const d1 = env.DB as unknown as TestD1;
    const gateway = new FakeOutboundGateway({ providerMessageId: 're_terminal_order' });
    const at = (second: number) => new Date(Date.UTC(2027, 0, 15, 8, 0, second)).toISOString();
    const sent = await sendWorkspaceMessage(env, session, { toEmail: 'alice@example.net', subject: 'Early bounce', body: 'Body' }, {
      requestId: 'early-bounce',
      gateway: {
        async send(input) {
          await applyResendDeliveryWebhook(env, 'early-bounce', {
            type: 'email.bounced', created_at: at(1), data: { email_id: 're_terminal_order' }
          });
          d1.beforePrepare = (sql) => {
            if (sql.includes('AS was_deferred')) throw new Error('transient replay read failure');
          };
          return gateway.send(input);
        }
      }
    });
    d1.beforePrepare = undefined;
    expect(sent.message.deliveryStatus).toBe('submitted');
    await applyResendDeliveryWebhook(env, 'live-delivery', {
      type: 'email.delivered', created_at: at(1 + offset), data: { email_id: 're_terminal_order' }
    });
    await reconcileDeferredResendEvents(env);

    const detail = await getWorkspaceMessageDeliveryDetail(env, session, sent.message.id);
    expect(detail).toMatchObject({
      status: 'bounced', lastEvent: 'email.bounced', attention: { kind: 'bounced', state: 'open' }
    });
    expect(detail?.events.map(({ id }) => id)).toContain('live-delivery');
    expect(await reconcileDeferredResendEvents(env)).toBe(0);
    database.close();
  });

  test('orders a terminal webhook whose lookup raced with provider acceptance', async () => {
    const { env, database, session } = setup();
    const d1 = env.DB as unknown as TestD1;
    const started = Promise.withResolvers<void>();
    const accept = Promise.withResolvers<void>();
    const providerMessageId = 're_terminal_acceptance';
    const gateway = new FakeOutboundGateway({ providerMessageId });
    const sent = sendWorkspaceMessage(env, session, { toEmail: 'alice@example.net', subject: 'Acceptance race', body: 'Body' }, {
      requestId: 'terminal-acceptance-race',
      gateway: {
        async send(input) {
          started.resolve();
          await accept.promise;
          return gateway.send(input);
        }
      }
    });
    const webhook = (id: string, type: string, second: number) => applyResendDeliveryWebhook(env, id, {
      type, created_at: new Date(Date.UTC(2027, 0, 15, 8, 0, second)).toISOString(), data: { email_id: providerMessageId }
    });
    await started.promise;
    await webhook('early-complaint', 'email.complained', 2);
    await webhook('early-bounce', 'email.bounced', 1);
    d1.beforeBatch = async () => {
      d1.beforeBatch = undefined;
      d1.beforePrepare = (sql) => {
        if (sql.includes('AS was_deferred')) throw new Error('transient replay read failure');
      };
      accept.resolve();
      await sent;
      d1.beforePrepare = undefined;
    };

    expect(await webhook('racing-delivery', 'email.delivered', 0)).toMatchObject({ matched: false });
    const { message } = await sent;
    expect(message.deliveryStatus).toBe('submitted');
    expect(await reconcileDeferredResendEvents(env)).toBe(3);
    expect(await getWorkspaceMessageDeliveryDetail(env, session, message.id)).toMatchObject({
      status: 'bounced', lastEvent: 'email.bounced', attention: { kind: 'bounced', state: 'open' }
    });
    database.close();
  });

  test('a late first acceptance attaches the provider ID without restoring an older attempt', async () => {
    const { env, database, session } = setup();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const providerMessageId = 're_late_first';
    const first = sendWorkspaceMessage(env, session, { toEmail: 'alice@example.net', subject: 'Late first acceptance', body: 'Body' }, {
      requestId: 'late-first-acceptance',
      gateway: { async send() {
        started.resolve();
        await finish.promise;
        return { status: 'submitted', providerMessageId, remoteStatus: 200 };
      } }
    });
    await started.promise;
    const message = database.query<{ id: string }, []>('SELECT id FROM workspace_messages').get()!;
    try {
      await retryWorkspaceMessageDelivery(env, session, message.id, { gateway:
        new FakeOutboundGateway({ error: new OutboundGatewayError('network_unknown', 'retry timeout') })
      });
    } finally {
      finish.resolve();
      await first;
    }
    const delivery = () => database.query('SELECT status, attempts, provider_message_id FROM workspace_delivery_statuses WHERE message_id = ?').get(message.id);
    expect(delivery()).toEqual({ status: 'submitting', attempts: 2, provider_message_id: providerMessageId });
    await applyResendDeliveryWebhook(env, 'late-first-delivered', {
      type: 'email.delivered', created_at: new Date().toISOString(), data: { email_id: providerMessageId }
    });
    expect(delivery()).toEqual({ status: 'delivered', attempts: 2, provider_message_id: providerMessageId });
    database.close();
  });

  test('attaches events for a superseded attempt without affecting the current provider receipt', async () => {
    const { env, database, session } = setup();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const providerMessageId = 're_older_attempt';
    const older = sendWorkspaceMessage(env, session, { toEmail: 'alice@example.net', subject: 'Superseded attempt', body: 'Body' }, {
      requestId: 'superseded-attempt',
      gateway: { async send() {
        started.resolve();
        await finish.promise;
        return { status: 'submitted', providerMessageId, remoteStatus: 200 };
      } }
    });
    await started.promise;
    const message = database.query<{ id: string }, []>('SELECT id FROM workspace_messages').get()!;
    try {
      await applyResendDeliveryWebhook(env, 'older-bounce', {
        type: 'email.bounced', created_at: new Date().toISOString(), data: { email_id: providerMessageId }
      });
      await retryWorkspaceMessageDelivery(env, session, message.id, {
        gateway: new FakeOutboundGateway({ providerMessageId: 're_newer_attempt' })
      });
    } finally {
      finish.resolve();
      await older;
    }
    await applyResendDeliveryWebhook(env, 'older-delivered', {
      type: 'email.delivered', created_at: new Date().toISOString(), data: { email_id: providerMessageId }
    });
    await reconcileDeferredResendEvents(env);
    const receipt = await getWorkspaceMessageDeliveryDetail(env, session, message.id);
    expect(receipt).toMatchObject({ status: 'submitted', resultKind: 'accepted', attention: null });
    expect(receipt?.events.map(({ id }) => id)).toEqual(expect.arrayContaining(['older-bounce', 'older-delivered']));
    database.close();
  });

  test.each([false, true])('replays early events when overlapping retries accept the same replacement ID (older returned %s)', async (olderReturned) => {
    const { env, database, session } = setup();
    const priorId = 're_before_overlap';
    const providerMessageId = 're_shared_replacement';
    const sent = await sendWorkspaceMessage(env, session, {
      toEmail: 'alice@example.net', subject: 'Overlapping replacement', body: 'Body'
    }, { requestId: 'overlapping-replacement', gateway: new FakeOutboundGateway({ providerMessageId: priorId }) });
    const messageId = sent.message.id;
    await applyResendDeliveryWebhook(env, 'overlap-prior-delay', {
      type: 'email.delivery_delayed', created_at: new Date().toISOString(), data: { email_id: priorId }
    });

    const olderStarted = Promise.withResolvers<void>();
    const olderFinish = Promise.withResolvers<void>();
    const newerStarted = Promise.withResolvers<void>();
    const newerFinish = Promise.withResolvers<void>();
    const accepted = new FakeOutboundGateway({ providerMessageId });
    const older = retryWorkspaceMessageDelivery(env, session, messageId, { gateway: { async send(input) {
      olderStarted.resolve();
      await olderFinish.promise;
      return accepted.send(input);
    } } });
    await Promise.race([olderStarted.promise, older]);
    const newer = retryWorkspaceMessageDelivery(env, session, messageId, { gateway: { async send(input) {
      newerStarted.resolve();
      await newerFinish.promise;
      return accepted.send(input);
    } } });
    try {
      await Promise.race([newerStarted.promise, newer]);
      const deliver = () => applyResendDeliveryWebhook(env, 'overlap-delivered', {
        type: 'email.delivered', created_at: new Date().toISOString(), data: { email_id: providerMessageId }
      });
      if (!olderReturned) expect(await deliver()).toMatchObject({ matched: false });
      olderFinish.resolve();
      expect((await older)?.message).toMatchObject({ deliveryStatus: 'submitting', deliveryAttempts: 3 });
      if (olderReturned) expect(await deliver()).toMatchObject({ matched: false });
    } finally {
      olderFinish.resolve();
      newerFinish.resolve();
      await Promise.all([older, newer]);
    }

    const detail = await getWorkspaceMessageDeliveryDetail(env, session, messageId);
    expect(detail).toMatchObject({ status: 'delivered', lastEvent: 'email.delivered', attention: null });
    expect(detail?.events).toContainEqual(expect.objectContaining({ id: 'overlap-delivered', providerMessageId }));
    expect(database.query('SELECT provider_message_id, attempts FROM workspace_delivery_statuses WHERE message_id = ?').get(messageId))
      .toEqual({ provider_message_id: providerMessageId, attempts: 3 });
    database.close();
  });

  test.each([false, true])('keeps the overlapping accepted ID when the newer retry is rejected (accepted first %s)', async (acceptedFirst) => {
    const { env, database, session } = setup();
    const priorId = 're_before_rejection';
    const replacementId = 're_confirmed_replacement';
    const sent = await sendWorkspaceMessage(env, session, {
      toEmail: 'alice@example.net', subject: 'Overlapping rejection', body: 'Body'
    }, { requestId: 'overlapping-rejection', gateway: new FakeOutboundGateway({ providerMessageId: priorId }) });
    const messageId = sent.message.id;
    await applyResendDeliveryWebhook(env, 'rejection-prior-delay', {
      type: 'email.delivery_delayed', created_at: new Date().toISOString(), data: { email_id: priorId }
    });

    const olderStarted = Promise.withResolvers<void>();
    const olderFinish = Promise.withResolvers<void>();
    const newerStarted = Promise.withResolvers<void>();
    const newerFinish = Promise.withResolvers<void>();
    const older = retryWorkspaceMessageDelivery(env, session, messageId, { gateway: { async send() {
      olderStarted.resolve();
      await olderFinish.promise;
      return { status: 'submitted', providerMessageId: replacementId, remoteStatus: 202 };
    } } });
    await Promise.race([olderStarted.promise, older]);
    const newer = retryWorkspaceMessageDelivery(env, session, messageId, { gateway: { async send() {
      newerStarted.resolve();
      await newerFinish.promise;
      throw new OutboundGatewayError('client_error', 'retry rejected', { remoteStatus: 422 });
    } } });
    try {
      await Promise.race([newerStarted.promise, newer]);
      if (acceptedFirst) { olderFinish.resolve(); await older; }
      else { newerFinish.resolve(); await newer; }
      expect(await applyResendDeliveryWebhook(env, 'replacement-delivered', {
        type: 'email.delivered', created_at: new Date().toISOString(), data: { email_id: replacementId }
      })).toMatchObject({ matched: false });
    } finally {
      olderFinish.resolve();
      newerFinish.resolve();
      await Promise.all([older, newer]);
    }
    expect(await getWorkspaceMessageDeliveryDetail(env, session, messageId))
      .toMatchObject({ status: 'delivered', resultKind: 'accepted', lastEvent: 'email.delivered', attention: null });
    expect(database.query('SELECT provider_message_id, attempts FROM workspace_delivery_statuses WHERE message_id = ?').get(messageId))
      .toEqual({ provider_message_id: replacementId, attempts: 3 });
    database.close();
  });

  test('rejects a stale draft before Web submission and keeps the concurrent edit and body', async () => {
    const { env, database, session } = setup();
    const gateway = new FakeOutboundGateway();
    const original = { toEmail: 'alice@example.net', subject: 'Before', body: 'Body' };
    const saved = await saveWorkspaceDraft(env, session, original);
    const draftId = saved.message.id;
    const current = { ...original, draftId, expectedUpdatedAt: saved.receipt.updatedAt };
    const d1 = env.DB as unknown as TestD1;
    d1.beforeBatch = async () => {
      d1.beforeBatch = undefined;
      database.query("UPDATE workspace_drafts SET subject='Newer',updated_at='2099-01-01T00:00:00Z' WHERE id=?").run(draftId);
    };
    await expect(sendWorkspaceMessage(env, session, current, { gateway })).rejects.toMatchObject({ code: 'DRAFT_CONFLICT' });
    await expect(sendWorkspaceMessage(env, session, current, { gateway })).rejects.toMatchObject({ code: 'DRAFT_CONFLICT' });
    expect(database.query('SELECT subject,body FROM workspace_drafts WHERE id=?').get(draftId))
      .toEqual({ subject: 'Newer',body: 'Body' });
    expect(database.query('SELECT id FROM workspace_messages WHERE id=?').get(draftId)).toBeNull();
    expect(gateway.sent).toHaveLength(0);
    database.close();
  });

  test('transfers persisted labels when a draft is sent', async () => {
    const { env, database, session } = setup();
    const draft = await saveWorkspaceDraft(env, session, { toEmail: 'alice@example.net', subject: 'Labeled', body: 'Body' });
    const label = await createMailLabel(env.DB, session.userId, 'Follow up');
    await setMailMessageLabel(env.DB, session.userId, label.id, { kind: 'draft', id: draft.message.id }, true);
    const sent = await sendWorkspaceMessage(env, session, {
      draftId: draft.message.id, toEmail: 'alice@example.net', subject: 'Labeled', body: 'Body'
    }, { gateway: new FakeOutboundGateway() });
    expect(sent.message.id).toBe(draft.message.id);
    expect(database.query(`SELECT message_kind, message_id FROM mail_message_labels WHERE owner_user_id = 'user-1'`).all())
      .toEqual([{ message_kind: 'workspace', message_id: sent.message.id }]);
  });
  test('persists before submission, returns submitted and deduplicates double-clicks', async () => {
    const { database, env, session } = setup();
    const gateway = new FakeOutboundGateway({ providerMessageId: 're_test_1' });
    const input = { to: [{ name: 'Alice', email: 'ALICE@example.net' }, 'second@example.net'],
      cc: [{ name: 'Copy', email: 'copy@example.net' }, { name: 'Duplicate', email: 'alice@example.net' }],
      bcc: ['blind@example.net', 'copy@example.net'], subject: 'Re: Contract', body: 'Reply',
      inReplyTo: '<original@example.net>', references: '<root@example.net> <original@example.net>' };

    const first = await sendWorkspaceMessage(env, session, input, { requestId: 'compose-1', gateway });
    expect(first.message.deliveryStatus).toBe('submitted');
    expect(first.message.deliveredAt).toBeNull();
    expect(first.message.messageId).toMatch(/^<sent-live-/);
    expect(gateway.sent).toHaveLength(1);
    expect(gateway.sent[0]).toMatchObject({
      idempotencyKey: 'flaremail:send:user-1:compose-1',
      from: 'FlareMail <mail@example.test>',
      to: ['Alice <alice@example.net>', 'second@example.net'],
      cc: ['Copy <copy@example.net>'],
      bcc: ['blind@example.net'],
      headers: { 'In-Reply-To': '<original@example.net>', References: '<root@example.net> <original@example.net>' }
    });
    expect(gateway.sent[0]?.replyTo).toBeUndefined();

    const duplicate = await sendWorkspaceMessage(env, session, input, { requestId: 'compose-1', gateway });
    const duplicateSession = session;
    expect(duplicate.message.id).toBe(first.message.id);
    expect(gateway.sent).toHaveLength(1);
    expect(database.query('SELECT COUNT(*) AS count FROM workspace_messages').get()).toEqual({ count: 1 });

    expect(database.query(`SELECT status, attempts, provider_message_id, delivered_at FROM workspace_delivery_statuses`).get())
      .toEqual({ status: 'submitted', attempts: 1, provider_message_id: 're_test_1', delivered_at: null });
    expect((await getWorkspaceMessageDeliveryDetail(env, duplicateSession, first.message.id))?.events[0]?.providerMessageId)
      .toBe('re_test_1');

    const envWithoutProvider = { ...env, OUTBOUND_PROVIDER: undefined };
    const replayWhileUnconfigured = await sendWorkspaceMessage(envWithoutProvider, duplicateSession, input, { requestId: 'compose-1' });
    expect(replayWhileUnconfigured.message.id).toBe(first.message.id);

    await expect(retryWorkspaceMessageDelivery(env, session, first.message.id, { gateway: new FakeOutboundGateway() }))
      .rejects.toMatchObject({ code: 'DELIVERY_NOT_RETRYABLE', reason: 'status_not_retryable' });
  });

  test('authorizes a selected managed address and ignores the legacy global sender', async () => {
    const { database, env, session } = setup();
    database.query(`INSERT INTO mail_addresses (
        id, owner_user_id, domain_id, email, local_part, display_name, signature,
        receive_enabled, send_enabled, lifecycle_status, routing_state, routing_owner
      ) VALUES ('address-2', 'user-1', 'domain-1', 'support@example.test', 'support', 'Support', '-- Support team',
        1, 1, 'active', 'active', 'flaremail')`).run();
    const gateway = new FakeOutboundGateway({ providerMessageId: 're_selected_sender' });
    const sent = await sendWorkspaceMessage({ ...env, OUTBOUND_FROM_EMAIL: 'legacy@another.test', OUTBOUND_FROM_NAME: 'Legacy' }, session, {
      senderAddressId: 'address-2', toEmail: 'alice@example.net', subject: 'Selected From', body: 'Hello'
    }, { requestId: 'selected-from', gateway });

    expect(gateway.sent[0]?.from).toBe('Support <support@example.test>');
    expect(gateway.sent[0]?.text).toBe('Hello\n\n-- Support team');
    expect(gateway.sent[0]?.replyTo).toBeUndefined();
    expect(gateway.sent[0]?.headers?.['Message-ID']).toMatch(/@example\.test>$/u);
    expect(sent.message).toMatchObject({ senderAddressId: 'address-2', fromName: 'Support', fromEmail: 'support@example.test' });
    expect(database.query(`SELECT sender_address_id, from_name, from_email, reply_to_json FROM workspace_messages WHERE id = ?`)
      .get(sent.message.id)).toEqual({
      sender_address_id: 'address-2', from_name: 'Support', from_email: 'support@example.test', reply_to_json: '[]'
    });

    await expect(sendWorkspaceMessage(env, session, {
      senderAddressId: 'another-owner-address', toEmail: 'alice@example.net', subject: 'Spoofed From', body: 'No'
    }, { requestId: 'spoofed-from', gateway: new FakeOutboundGateway() }))
      .rejects.toMatchObject({ code: 'OUTBOUND_SENDER_NOT_SELECTED' });
    expect(database.query(`SELECT COUNT(*) AS count FROM workspace_messages`).get()).toEqual({ count: 1 });
  });

  test('requires an explicit sender when the workspace has no default', async () => {
    const { database, env, session } = setup();
    database.query(`UPDATE mail_addresses SET is_default_sender = 0 WHERE id = 'address-1'`).run();
    await expect(sendWorkspaceMessage(env, session, {
      senderAddressId: null, toEmail: 'alice@example.net', subject: 'No sender', body: 'No'
    }, { requestId: 'no-sender', gateway: new FakeOutboundGateway() }))
      .rejects.toMatchObject({ code: 'OUTBOUND_SENDER_NOT_SELECTED' });
    expect(database.query(`SELECT COUNT(*) AS count FROM workspace_messages`).get()).toEqual({ count: 0 });
  });

  test('sanitizes HTML-only payloads before provider submission and blocks remote images', async () => {
    const { env, session } = setup();
    const gateway = new FakeOutboundGateway({ providerMessageId: 're_html_1' });
    await sendWorkspaceMessage(env, session, {
      toEmail: 'alice@example.net', subject: 'HTML', body: '',
      html: '<p>Hello <a href="https://example.com">portal</a></p><script>alert(1)</script><img src="https://tracker.example/pixel">'
    }, { requestId: 'html-1', gateway });
    expect(gateway.sent[0]?.text).toBe('Hello portal\n\n-- Owner');
    expect(gateway.sent[0]?.html).toBe('<p>Hello <a href="https://example.com" target="_blank" rel="noopener noreferrer">portal</a></p><br><br>-- Owner');
    expect(gateway.sent[0]?.html).not.toContain('fm-link-target');
    expect(gateway.sent[0]?.html).not.toContain('tracker.example');
  });

  test('does not reveal or retry a message owned by another user', async () => {
    const { env, session } = setup();
    const sent = await sendWorkspaceMessage(env, session, { toEmail: 'alice@example.net', subject: 'Private', body: 'Body' }, {
      requestId: 'private', gateway: new FakeOutboundGateway({ providerMessageId: 're_private' })
    });
    const otherSession = { ...session, userId: 'user-2' };
    expect(await retryWorkspaceMessageDelivery(env, otherSession, sent.message.id, { gateway: new FakeOutboundGateway() })).toBeNull();
  });

  test('replays a delay received before the first retry confirmed the provider ID', async () => {
    const { env, session, database } = setup();
    const sent = await sendWorkspaceMessage(env, session, { toEmail: 'alice@example.net', subject: 'Unknown outcome', body: 'Body' }, {
      requestId: 'unconfirmed-provider', gateway: new FakeOutboundGateway({ error: new OutboundGatewayError('network_unknown', 'outcome unknown') })
    });
    database.query("UPDATE workspace_delivery_attempts SET started_at = datetime('now', '-1 minute') WHERE message_id = ?").run(sent.message.id);
    const event = await applyResendDeliveryWebhook(env, 'svix-early-delay', {
      type: 'email.delivery_delayed', created_at: new Date(Date.now() - 5000).toISOString(), data: { email_id: 're_unknown' }
    });
    expect(event).toMatchObject({ matched: false });
    await retryWorkspaceMessageDelivery(env, session, sent.message.id, {
      gateway: new FakeOutboundGateway({ providerMessageId: 're_unknown' })
    });
    expect(await getWorkspaceMessageDeliveryDetail(env, session, sent.message.id)).toMatchObject({
      status: 'delayed', attention: { kind: 'delayed', state: 'open' }
    });
  });

  test.each(['rate_limited', 'timeout', 'network_unknown'] as const)('preserves the prior event until retry %s is settled', async (kind) => {
    const { env, session, database } = setup();
    const providerId = 're_rate_limit_prior';
    const sent = await sendWorkspaceMessage(env, session, { toEmail: 'alice@example.net', subject: 'Rate limit', body: 'Body' }, {
      requestId: 'rate-limit-replay', gateway: new FakeOutboundGateway({ providerMessageId: providerId })
    });
    await applyResendDeliveryWebhook(env, 'svix-rate-limit-delay', {
      type: 'email.delivery_delayed', created_at: new Date(Date.now() - 4000).toISOString(), data: { email_id: providerId }
    });
    const result = await retryWorkspaceMessageDelivery(env, session, sent.message.id, { gateway: {
      async send() {
        const deferred = await applyResendDeliveryWebhook(env, 'svix-rate-limit-sent', {
          type: 'email.sent', created_at: new Date(Date.now() - 1000).toISOString(), data: { email_id: providerId }
        });
        expect(deferred).toMatchObject({ matched: true, ignored: true });
        throw new OutboundGatewayError(kind, `retry ${kind}`);
      }
    } });
    if (kind === 'rate_limited') {
      expect(result?.message).toMatchObject({ deliveryStatus: 'sent', deliveryLastEvent: 'email.sent' });
    } else {
      expect(result?.message).toMatchObject({ deliveryStatus: 'submitting', deliveryLastEvent: 'submission' });
      expect(await applyResendDeliveryWebhook(env, 'sent-after-uncertain-retry', {
        type: 'email.sent', created_at: new Date().toISOString(), data: { email_id: providerId }
      })).toMatchObject({ matched: true, ignored: true });
      expect(await reconcileDeferredResendEvents(env)).toBe(0);
      database.query("UPDATE workspace_delivery_attempts SET started_at = datetime('now', '-16 minutes') WHERE message_id = ? AND attempt_number = 2")
        .run(sent.message.id);
      expect(await reconcileDeferredResendEvents(env)).toBe(2);
    }
    expect(await getWorkspaceMessageDeliveryDetail(env, session, sent.message.id)).toMatchObject({
      status: 'sent', lastEvent: 'email.sent', attention: { kind: 'delayed', state: 'open' }
    });
    database.close();
  });

  test.each([
    ['email.sent', true, -1_000], ['email.sent', false, -1_000],
    ['email.delivery_delayed', true, -1_000], ['email.delivery_delayed', false, -1_000],
    ['email.sent', true, 1_000], ['email.sent', false, 1_000],
    ['email.delivery_delayed', true, 1_000], ['email.delivery_delayed', false, 1_000]
  ] as const)('keeps a rejected retry after prior-ID %s (queued %s, offset %s)', async (type, queued, offset) => {
    const { env, session, database } = setup();
    const providerId = 're_rejected_retry';
    const initial = await sendWorkspaceMessage(env, session, { toEmail: 'alice@example.net', subject: 'Rejected retry', body: 'Body' }, {
      requestId: 'rejected-retry', gateway: new FakeOutboundGateway({ providerMessageId: providerId })
    });
    const messageId = initial.message.id;
    const at = (offset: number) => new Date(Date.now() + offset).toISOString();
    await applyResendDeliveryWebhook(env, 'original-delay', {
      type: 'email.delivery_delayed', created_at: at(-4_000), data: { email_id: providerId }
    });
    const priorWebhook = () => {
      const retry = database.query<{ started_at: string }, [string]>(
        'SELECT started_at FROM workspace_delivery_attempts WHERE message_id = ? AND attempt_number = 2').get(messageId)!;
      return { type, created_at: new Date(Date.parse(retry.started_at) + offset).toISOString(), data: { email_id: providerId } };
    };
    await retryWorkspaceMessageDelivery(env, session, messageId, { gateway: {
      async send() {
        if (queued) expect(await applyResendDeliveryWebhook(env, 'prior-id-webhook', priorWebhook())).toMatchObject({ ignored: true });
        throw new OutboundGatewayError('client_error', 'retry rejected', { remoteStatus: 422, retryable: false });
      }
    } });
    if (!queued) expect(await applyResendDeliveryWebhook(env, 'prior-id-webhook', priorWebhook())).toMatchObject({ ignored: true });

    const detail = await getWorkspaceMessageDeliveryDetail(env, session, messageId);
    expect(detail).toMatchObject({
      status: 'failed', resultKind: 'permanent_failure', lastEvent: 'submission', attention: { kind: 'failed', state: 'open' }
    });
    expect(detail?.events).toContainEqual(expect.objectContaining({ id: 'prior-id-webhook', type }));
  });

  test.each([
    ['email.sent', 'accepted'], ['email.delivery_delayed', 'accepted'],
    ['email.sent', 'rejected'], ['email.delivery_delayed', 'rejected']
  ] as const)('reconciles %s when an overdue same-ID retry is %s', async (type, outcome) => {
    const { env, session, database } = setup();
    const providerId = 're_slow_retry';
    const initial = await sendWorkspaceMessage(env, session, { toEmail: 'alice@example.net', subject: 'Slow retry', body: 'Body' }, {
      requestId: 'slow-retry-replay', gateway: new FakeOutboundGateway({ providerMessageId: providerId })
    });
    const messageId = initial.message.id;
    await applyResendDeliveryWebhook(env, 'slow-original-delay', {
      type: 'email.delivery_delayed', created_at: new Date(Date.now() - 4000).toISOString(), data: { email_id: providerId }
    });
    let replayed = 0;
    const retry = await retryWorkspaceMessageDelivery(env, session, messageId, { gateway: {
      async send() {
        database.query('UPDATE workspace_delivery_attempts SET started_at = ? WHERE message_id = ? AND attempt_number = 2')
          .run(new Date(Date.now() - 16 * 60_000).toISOString(), messageId);
        const event = await applyResendDeliveryWebhook(env, 'slow-deferred-event', {
          type, created_at: new Date().toISOString(), data: { email_id: providerId }
        });
        expect(event).toMatchObject({ matched: true, ignored: true });
        replayed = await reconcileDeferredResendEvents(env);
        if (outcome === 'rejected') throw new OutboundGatewayError('client_error', 'retry rejected', { remoteStatus: 422 });
        return { status: 'submitted', providerMessageId: providerId, remoteStatus: 200 };
      }
    } });
    expect(replayed).toBe(1);
    const finalEvent = outcome === 'rejected' ? 'submission' : type;
    const finalStatus = outcome === 'rejected' ? 'failed' : type === 'email.sent' ? 'sent' : 'delayed';
    expect(retry?.message).toMatchObject({ deliveryStatus: finalStatus, deliveryLastEvent: finalEvent, deliveryAttempts: 2 });
    const detail = await getWorkspaceMessageDeliveryDetail(env, session, messageId);
    expect(detail).toMatchObject({ status: finalStatus, lastEvent: finalEvent });
    if (outcome === 'rejected') {
      expect(retry?.message).toMatchObject({ deliveryRemoteStatus: 422, deliveryResultKind: 'permanent_failure' });
      expect(database.query(`SELECT state FROM workspace_delivery_attention
        WHERE message_id = ? AND attempt_number = 2 AND kind = 'failed' AND closed_at IS NULL`).get(messageId))
        .toEqual({ state: 'open' });
    }
    expect(database.query('SELECT status, provider_message_id FROM workspace_delivery_attempts WHERE message_id = ? AND attempt_number = 2').get(messageId))
      .toEqual(outcome === 'rejected'
        ? { status: 'failed', provider_message_id: null }
        : { status: 'submitted', provider_message_id: providerId });
  });

  test.each(['scheduled', 'focused'])('replays an already-queued terminal event during a live retry (%s)', async (mode) => {
    const { env, database, session } = setup();
    const d1 = env.DB as unknown as TestD1;
    const providerId = 're_queued_terminal_retry';
    const gateway = new FakeOutboundGateway({ providerMessageId: providerId });
    const webhook = (id: string, type: string, second: number) => applyResendDeliveryWebhook(env, id, {
      type, created_at: new Date(Date.UTC(2027, 0, 15, 8, 0, second)).toISOString(), data: { email_id: providerId }
    });
    const { message } = await sendWorkspaceMessage(env, session, { toEmail: 'alice@example.net', subject: 'Queued terminal', body: 'Body' }, {
      requestId: 'queued-terminal-retry',
      gateway: {
        async send(input) {
          await webhook('queued-bounce', 'email.bounced', 10);
          d1.beforePrepare = (sql) => {
            if (sql.includes('AS was_deferred')) throw new Error('transient replay read failure');
          };
          return gateway.send(input);
        }
      }
    });
    d1.beforePrepare = undefined;
    await webhook('live-delay', 'email.delivery_delayed', 0);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const retry = retryWorkspaceMessageDelivery(env, session, message.id, { gateway: {
      async send(input) {
        started.resolve();
        await finish.promise;
        return gateway.send(input);
      }
    } });
    await started.promise;
    try {
      for (let i = 1; i <= 4; i++) {
        expect(await webhook(`held-sent-${i}`, 'email.sent', i)).toMatchObject({ ignored: true });
      }
      const scope = mode === 'focused' ? { userId: session.userId, messageId: message.id } : {};
      expect(await reconcileDeferredResendEvents(env, scope)).toBe(1);
      expect(await getWorkspaceMessageDeliveryDetail(env, session, message.id)).toMatchObject({
        status: 'bounced', lastEvent: 'email.bounced', attention: { kind: 'bounced', state: 'open' }
      });
      expect(database.query(`SELECT COUNT(*) AS count FROM workspace_outbound_events
        WHERE svix_id GLOB 'held-sent-*' AND json_extract(payload_json, '$._flaremailDeferred') = 1`).get())
        .toEqual({ count: 4 });
    } finally {
      finish.resolve();
      await retry;
    }
    expect((await retry)?.message).toMatchObject({ deliveryStatus: 'bounced', deliveryAttempts: 2 });
    database.close();
  });

  test('records the successful HTTP response without replacing a same-ID bounce during retry', async () => {
    const { env, database, session } = setup();
    const providerId = 're_terminal_during_retry';
    const first = await sendWorkspaceMessage(env, session, { toEmail: 'alice@example.net', subject: 'Terminal retry', body: 'Body' }, {
      requestId: 'terminal-during-retry', gateway: new FakeOutboundGateway({ providerMessageId: providerId })
    });
    const id = first.message.id;
    await applyResendDeliveryWebhook(env, 'terminal-retry-delay', {
      type: 'email.delivery_delayed', created_at: new Date().toISOString(), data: { email_id: providerId }
    });
    const limited = await retryWorkspaceMessageDelivery(env, session, id, { gateway: new FakeOutboundGateway({
      error: new OutboundGatewayError('rate_limited', 'Rate limited', { remoteStatus: 429 })
    }) });
    expect(limited?.message.deliveryRemoteStatus).toBe(429);

    const bounceAt = new Date().toISOString();
    const retried = await retryWorkspaceMessageDelivery(env, session, id, { gateway: {
      async send() {
        const event = await applyResendDeliveryWebhook(env, 'terminal-retry-bounce', {
          type: 'email.bounced', created_at: bounceAt, data: { email_id: providerId }
        });
        expect(event).toMatchObject({ matched: true, ignored: false });
        return { status: 'submitted', providerMessageId: providerId, remoteStatus: 200 };
      }
    } });
    expect(retried?.message).toMatchObject({
      deliveryStatus: 'bounced', deliveryResultKind: 'permanent_failure', deliveryLastEvent: 'email.bounced',
      deliveryLastEventAt: bounceAt, deliveryRemoteStatus: 200, deliveryAttempts: 3
    });

    const current = { messageId: id, userId: session.userId, provider: 'resend', providerMessageId: providerId, attempts: 3 };
    for (const mismatch of [{ attempts: 2 }, { provider: 'fake' }, { providerMessageId: 're_other' }, { userId: 'other-owner' }]) {
      const result = await recordAcceptedResponseOnWebhookReceipt(env.DB, { ...current, ...mismatch }, 202).run();
      expect(result.meta.changes).toBe(0);
    }

    const d1 = env.DB as unknown as TestD1;
    d1.beforePrepare = (sql) => {
      if (!sql.includes('INSERT INTO workspace_outbound_receipts')) return;
      d1.beforePrepare = undefined;
      database.query('UPDATE workspace_outbound_receipts SET remote_status = 202 WHERE message_id = ?').run(id);
    };
    const laterBounceAt = new Date(Date.parse(bounceAt) + 1_000).toISOString();
    await applyResendDeliveryWebhook(env, 'terminal-retry-bounce-update', {
      type: 'email.bounced', created_at: laterBounceAt, data: { email_id: providerId }
    });
    expect(database.query('SELECT remote_status, last_event_at FROM workspace_outbound_receipts WHERE message_id = ?').get(id))
      .toEqual({ remote_status: 202, last_event_at: laterBounceAt });
    database.close();
  });

  test('rejects a retry if a definitive failure commits before the attempt is claimed', async () => {
    const { env, session, database } = setup();
    const sent = await sendWorkspaceMessage(env, session, { toEmail: 'alice@example.net', subject: 'Concurrent failure', body: 'Body' }, {
      requestId: 'terminal-before-claim', gateway: new FakeOutboundGateway({ providerMessageId: 're_race' })
    });
    await applyResendDeliveryWebhook(env, 'svix-race-delay', {
      type: 'email.delivery_delayed', created_at: new Date().toISOString(), data: { email_id: 're_race' }
    });
    const d1 = env.DB as unknown as TestD1;
    d1.beforePrepare = (sql) => {
      if (!sql.includes('UPDATE workspace_delivery_statuses AS delivery')) return;
      d1.beforePrepare = undefined;
      database.query("UPDATE workspace_delivery_statuses SET status = 'failed', last_event = 'email.failed' WHERE message_id = ?").run(sent.message.id);
    };
    const retryGateway = new FakeOutboundGateway({ providerMessageId: 're_race' });
    await expect(retryWorkspaceMessageDelivery(env, session, sent.message.id, { gateway: retryGateway }))
      .rejects.toMatchObject({ code: 'DELIVERY_NOT_RETRYABLE', reason: 'status_not_retryable' });
    expect(retryGateway.sent).toEqual([]);
    expect(database.query('SELECT attempt_number FROM workspace_delivery_attempts WHERE message_id = ?').all(sent.message.id))
      .toEqual([{ attempt_number: 1 }]);
    expect(await getWorkspaceMessageDeliveryDetail(env, session, sent.message.id)).toMatchObject({
      status: 'failed', attention: { kind: 'failed', state: 'open' }
    });
  });

  test('keeps a definitive provider failure and rejects a same-key acceptance replay', async () => {
    const { env, session } = setup();
    const sent = await sendWorkspaceMessage(env, session, { toEmail: 'alice@example.net', subject: 'Provider failure', body: 'Body' }, {
      requestId: 'provider-failure', gateway: new FakeOutboundGateway({ providerMessageId: 're_failed' })
    });
    await applyResendDeliveryWebhook(env, 'svix-failed', {
      type: 'email.failed', created_at: new Date().toISOString(), data: { email_id: 're_failed' }
    });
    const retryGateway = new FakeOutboundGateway({ providerMessageId: 're_failed' });
    await expect(retryWorkspaceMessageDelivery(env, session, sent.message.id, { gateway: retryGateway }))
      .rejects.toMatchObject({ code: 'DELIVERY_NOT_RETRYABLE', reason: 'result_not_retryable' });
    expect(retryGateway.sent).toEqual([]);
    expect(await getWorkspaceMessageDeliveryDetail(env, session, sent.message.id)).toMatchObject({
      status: 'failed', lastEvent: 'email.failed', attention: { kind: 'failed', state: 'open' }
    });
  });

  test('rejects a message whose persisted message and delivery keys diverge', async () => {
    const { env, database, session } = setup();
    const sent = await sendWorkspaceMessage(env, session, { toEmail: 'alice@example.net', subject: 'Key', body: 'Body' }, {
      requestId: 'key-mismatch', gateway: new FakeOutboundGateway({ error: new OutboundGatewayError('network_unknown', 'outcome unknown') })
    });
    database.query(`UPDATE workspace_messages SET idempotency_key = 'flaremail:send:user-1:tampered' WHERE id = ?`).run(sent.message.id);
    await expect(retryWorkspaceMessageDelivery(env, session, sent.message.id, { gateway: new FakeOutboundGateway() }))
      .rejects.toMatchObject({ code: 'DELIVERY_NOT_RETRYABLE', reason: 'message_idempotency_key_mismatch' });
  });

  test('requires a client idempotency key when no persisted draft identifies the logical send', async () => {
    const { env, session } = setup();
    await expect(sendWorkspaceMessage(env, session, { toEmail: 'alice@example.net', subject: 'Hello', body: 'Body' }, {
      gateway: new FakeOutboundGateway()
    })).rejects.toMatchObject({ kind: 'client_error' });
  });

  test('keeps an unknown network outcome in submitting state for same-key retry', async () => {
    const { database, env, session } = setup();
    const gateway = { async send() {
      await Bun.sleep(20);
      throw new OutboundGatewayError('network_unknown', 'outcome unknown');
    } };
    const result = await sendWorkspaceMessage(env, session,
      { toEmail: 'alice@example.net', subject: 'Hello', body: 'Body' },
      { requestId: 'compose-unknown', gateway });
    expect(result.message.deliveryStatus).toBe('submitting');
    expect(result.message.deliveryResultKind).toBe('temporary_failure');
    expect(database.query(`SELECT status, completed_at FROM workspace_delivery_attempts`).get())
      .toEqual({ status: 'submitting', completed_at: null });
    const timing = database.query<{ startedAt: string; reportedAt: string; eligibleAt: string }, []>(`
      SELECT attempt.started_at AS startedAt, receipt.last_event_at AS reportedAt, attention.eligible_at AS eligibleAt
      FROM workspace_delivery_attempts attempt
      JOIN workspace_outbound_receipts receipt USING (message_id)
      JOIN workspace_delivery_attention attention USING (message_id)
    `).get()!;
    expect(Date.parse(timing.reportedAt)).toBeGreaterThan(Date.parse(timing.startedAt));
    expect(timing.eligibleAt).toBe(new Date(Date.parse(timing.startedAt) + 15 * 60_000).toISOString());
    database.query(`UPDATE mail_addresses SET is_default_sender = 0 WHERE id = 'address-1'`).run();
    database.query(`INSERT INTO mail_addresses (
        id, owner_user_id, domain_id, email, local_part, display_name, signature,
        receive_enabled, send_enabled, lifecycle_status, routing_state, routing_owner, is_default_sender
      ) VALUES ('address-2', 'user-1', 'domain-1', 'other@example.test', 'other', 'Other sender', '-- Changed signature',
        1, 1, 'active', 'active', 'flaremail', 1)`).run();

    const retryGateway = new FakeOutboundGateway({ providerMessageId: 're_after_unknown' });
    const retried = await retryWorkspaceMessageDelivery({ ...env, OUTBOUND_FROM_EMAIL: 'legacy@elsewhere.test', OUTBOUND_FROM_NAME: 'Legacy' }, session, result.message.id, { gateway: retryGateway });
    expect(retried?.message.deliveryStatus).toBe('submitted');
    expect(retryGateway.sent[0]?.idempotencyKey).toBe('flaremail:send:user-1:compose-unknown');
    expect(retryGateway.sent[0]?.from).toBe('FlareMail <mail@example.test>');
    expect(retryGateway.sent[0]?.text).toBe('Body\n\n-- Owner');
    expect(retryGateway.sent[0]?.replyTo).toBeUndefined();
    expect(database.query(`SELECT status, attempts, provider_message_id FROM workspace_delivery_statuses`).get())
      .toEqual({ status: 'submitted', attempts: 2, provider_message_id: 're_after_unknown' });
  });

  test('does not change a persisted delivery state when its original sender is disabled', async () => {
    const { database, env, session } = setup();
    const firstGateway = new FakeOutboundGateway({ error: new OutboundGatewayError('network_unknown', 'outcome unknown') });
    const sent = await sendWorkspaceMessage(env, session, { toEmail: 'alice@example.net', subject: 'Retry guard', body: 'Body' }, {
      requestId: 'retry-disabled-sender', gateway: firstGateway
    });
    database.query(`UPDATE mail_addresses SET send_enabled = 0, is_default_sender = 0 WHERE id = 'address-1'`).run();
    const retryGateway = new FakeOutboundGateway({ providerMessageId: 'must_not_submit' });

    await expect(retryWorkspaceMessageDelivery(env, session, sent.message.id, { gateway: retryGateway }))
      .rejects.toMatchObject({ code: 'OUTBOUND_SENDER_DISABLED' });
    expect(retryGateway.sent).toHaveLength(0);
    expect(database.query(`SELECT status, attempts FROM workspace_delivery_statuses WHERE message_id = ?`).get(sent.message.id))
      .toEqual({ status: 'submitting', attempts: 1 });
  });

  test('refuses ordinary retry after the provider idempotency window expires', async () => {
    const { env, database, session } = setup();
    const first = await sendWorkspaceMessage(env, session, { toEmail: 'alice@example.net', subject: 'Old', body: 'Body' }, {
      requestId: 'expired', gateway: new FakeOutboundGateway({ error: new OutboundGatewayError('network_unknown', 'outcome unknown') })
    });
    database.query(`UPDATE workspace_delivery_attempts SET started_at = ?, created_at = ? WHERE message_id = ?`).run('2026-08-12T00:00:00.000Z', '2026-08-12T00:00:00.000Z', first.message.id);
    await expect(retryWorkspaceMessageDelivery(env, session, first.message.id, { gateway: new FakeOutboundGateway() }))
      .rejects.toMatchObject({ kind: 'idempotency_expired' });
  });

  test('sends a large draft from its canonical body and refuses edited projections', async () => {
    const { env, database, session } = setup();
    const large = 'canonical-tail😀'.repeat(30_000);
    const draft = await saveWorkspaceDraft(env, session, {
      toEmail: 'alice@example.net', subject: 'Large draft', body: large
    });
    const stored = database.query('SELECT body, body_object_id FROM workspace_drafts WHERE id = ?').get(draft.message.id) as {
      body: string; body_object_id: string;
    };
    expect(stored.body.length).toBeLessThan(large.length);

    const legacyGateway = new FakeOutboundGateway({ providerMessageId: 're_large_legacy' });
    await sendWorkspaceMessage(env, session, {
      draftId: draft.message.id,
      toEmail: 'alice@example.net',
      subject: 'Large draft',
      body: stored.body
    }, { gateway: legacyGateway });
    expect(legacyGateway.sent[0]?.text).toBe(`${large}\n\n-- Owner`);

    const second = await saveWorkspaceDraft(env, session, {
      toEmail: 'alice@example.net', subject: 'Large draft 2', body: large
    });
    const secondStored = database.query('SELECT body FROM workspace_drafts WHERE id = ?').get(second.message.id) as { body: string };
    await expect(sendWorkspaceMessage(env, session, {
      draftId: second.message.id,
      toEmail: 'alice@example.net',
      subject: 'Large draft 2',
      body: `${secondStored.body}edited without canonical load`
    }, { gateway: new FakeOutboundGateway() })).rejects.toBeInstanceOf(DraftBodyReloadRequiredError);
    expect(database.query('SELECT id FROM workspace_drafts WHERE id = ?').get(second.message.id)).not.toBeNull();

    const edited = `${large}\ncanonical edit`;
    const editedGateway = new FakeOutboundGateway({ providerMessageId: 're_large_edited' });
    await sendWorkspaceMessage(env, session, {
      draftId: second.message.id,
      bodyRevision: second.bodyRevision ?? undefined,
      toEmail: 'alice@example.net',
      subject: 'Large draft 2',
      body: edited
    }, { gateway: editedGateway });
    expect(editedGateway.sent[0]?.text).toBe(`${edited}\n\n-- Owner`);
  });

  test('atomically transfers verified draft attachments and reuses them on same-key retry', async () => {
    const { env, database, session } = setup();
    const draft = await saveWorkspaceDraft(env, session, {
      toEmail: 'alice@example.net', subject: 'Attached', body: 'See attachment.'
    });
    const attachmentId = '019d1234-5678-4abc-8def-0123456789ab';
    const key = `outbound/v1/2026-08-19/${attachmentId}/019d1234-5678-4abc-8def-1123456789ab.bin`;
    const attachmentBytes = new TextEncoder().encode('verified attachment');
    const sha256 = [...new Uint8Array(await crypto.subtle.digest('SHA-256', attachmentBytes))]
      .map((byte) => byte.toString(16).padStart(2, '0')).join('');
    await env.BUCKET.put(key, attachmentBytes);
    database.query(`INSERT INTO workspace_attachments
      (id, user_id, message_id, filename, content_type, size, inline, content_id, r2_key, relation_type, state, sha256, disposition, updated_at)
      VALUES (?, 'user-1', ?, 'evidence.txt', 'text/plain', ?, 0, NULL, ?, 'draft', 'ready', ?, 'attachment', '2026-08-19T00:00:00.000Z')`)
      .run(attachmentId, draft.message.id, attachmentBytes.byteLength, key, sha256);
    database.query(`UPDATE workspace_drafts SET attachment_revision = 1 WHERE id = ?`).run(draft.message.id);

    await expect(sendWorkspaceMessage(env, session, {
      draftId: draft.message.id, attachmentRevision: 0, toEmail: 'alice@example.net', subject: 'Attached', body: 'See attachment.'
    }, { gateway: new FakeOutboundGateway() })).rejects.toBeInstanceOf(DraftConflictError);
    expect(database.query(`SELECT id FROM workspace_drafts WHERE id = ?`).get(draft.message.id)).not.toBeNull();

    const firstGateway = new FakeOutboundGateway({ error: new OutboundGatewayError('network_unknown', 'outcome unknown') });
    const sent = await sendWorkspaceMessage(env, session, {
      draftId: draft.message.id, attachmentRevision: 1, toEmail: 'alice@example.net', subject: 'Attached', body: 'See attachment.'
    }, { gateway: firstGateway });
    expect(firstGateway.sent[0]?.attachments?.[0]).toMatchObject({ filename: 'evidence.txt', contentType: 'text/plain' });
    expect([...firstGateway.sent[0]!.attachments![0]!.bytes]).toEqual([...attachmentBytes]);
    expect(sent.message.labels).toContain('Attachment');
    expect(database.query(`SELECT relation_type, message_id, state FROM workspace_attachments WHERE id = ?`).get(attachmentId))
      .toEqual({ relation_type: 'message', message_id: sent.message.id, state: 'ready' });
    expect(database.query(`SELECT id FROM workspace_drafts WHERE id = ?`).get(draft.message.id)).toBeNull();
    expect((env.BUCKET as unknown as TestBucket).objects.has(key)).toBe(true);

    const retryGateway = new FakeOutboundGateway({ providerMessageId: 're_attachment_retry' });
    const retried = await retryWorkspaceMessageDelivery(env, session, sent.message.id, { gateway: retryGateway });
    expect(retried?.message.deliveryStatus).toBe('submitted');
    expect([...retryGateway.sent[0]!.attachments![0]!.bytes]).toEqual([...attachmentBytes]);
    expect(retryGateway.sent[0]?.idempotencyKey).toBe(`flaremail:send:${sent.message.id}`);
  });

  test('rejects oversized persisted attachment metadata before reading R2 bytes', async () => {
    const { env, database, session } = setup();
    const draft = await saveWorkspaceDraft(env, session, {
      toEmail: 'alice@example.net', subject: 'Oversized attachment', body: 'Do not read the object.'
    });
    const attachmentId = '019d1234-5678-4abc-8def-4123456789ab';
    database.query(`INSERT INTO workspace_attachments
      (id, user_id, message_id, filename, content_type, size, inline, content_id, r2_key, relation_type, state, sha256, disposition, updated_at)
      VALUES (?, 'user-1', ?, 'oversized.bin', 'application/octet-stream', ?, 0, NULL, 'missing-oversized-object', 'draft', 'ready', ?, 'attachment', '2026-08-19T00:00:00.000Z')`)
      .run(attachmentId, draft.message.id, MAX_OUTBOUND_ATTACHMENT_BYTES + 1, '0'.repeat(64));
    database.query(`UPDATE workspace_drafts SET attachment_revision = 1 WHERE id = ?`).run(draft.message.id);

    await expect(sendWorkspaceMessage(env, session, {
      draftId: draft.message.id,
      attachmentRevision: 1,
      toEmail: 'alice@example.net',
      subject: 'Oversized attachment',
      body: 'Do not read the object.'
    }, { gateway: new FakeOutboundGateway() })).rejects.toMatchObject({ kind: 'configuration' });
    expect(database.query('SELECT COUNT(*) AS count FROM workspace_messages').get()).toEqual({ count: 0 });
  });

  test('sends without logically removed attachments while their cleanup pointer remains durable', async () => {
    const { env, database, session } = setup();
    const draft = await saveWorkspaceDraft(env, session, {
      toEmail: 'alice@example.net', subject: 'Removed attachment', body: 'No attachment remains.'
    });
    const attachmentId = '019d1234-5678-4abc-8def-2123456789ab';
    const key = `outbound/v1/2026-08-19/${attachmentId}/019d1234-5678-4abc-8def-3123456789ab.bin`;
    database.query(`INSERT INTO workspace_attachments
      (id, user_id, message_id, filename, content_type, size, inline, content_id, r2_key, relation_type, state, disposition, updated_at, delete_after)
      VALUES (?, 'user-1', ?, 'removed.txt', 'text/plain', 1, 0, NULL, ?, 'draft', 'delete_pending', 'attachment',
        '2026-08-19T00:00:00.000Z', '2026-08-20T00:00:00.000Z')`)
      .run(attachmentId, draft.message.id, key);
    database.query(`UPDATE workspace_drafts SET attachment_revision = 1 WHERE id = ?`).run(draft.message.id);
    const gateway = new FakeOutboundGateway({ providerMessageId: 're_without_removed' });

    const sent = await sendWorkspaceMessage(env, session, {
      draftId: draft.message.id,
      attachmentRevision: 1,
      toEmail: 'alice@example.net',
      subject: 'Removed attachment',
      body: 'No attachment remains.'
    }, { gateway });

    expect(gateway.sent[0]?.attachments).toBeUndefined();
    expect(sent.message.labels).not.toContain('Attachment');
    expect(database.query(`SELECT state, r2_key FROM workspace_attachments WHERE id = ?`).get(attachmentId))
      .toEqual({ state: 'delete_pending', r2_key: key });
  });
});

test('verified Telegram notification, ForceReply and native Reply keep simultaneous confirmation snapshots independent', async () => {
  const { database, env: baseEnv } = setupTelegramReply();
  const now = new Date().toISOString();
  database.exec(`
    INSERT INTO workspace_owner (singleton, user_id) VALUES (1, 'user-1');
    INSERT INTO workspace_telegram_bindings (user_id, binding_id, state, telegram_user_id, telegram_chat_id,
      enabled, interaction_enabled, reply_enabled, locale, created_at, updated_at)
    VALUES ('user-1', 'binding', 'active', '42', '42', 1, 1, 1, 'en', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
  `);
  database.query(`INSERT INTO email_messages (id, owner_user_id, "from", "to", subject, "timestamp", raw_key, message_id,
    mail_domain_id, mail_address_id, recipient_status)
    VALUES ('other-inbound', 'user-1', 'Other <other@example.test>', 'mail@example.test', 'Other subject', ?,
    'other-synthetic.eml', '<other@example.test>', 'domain-1', 'address-1', 'managed')`).run(now);
  const queue = database.query(`INSERT INTO workspace_telegram_deliveries (id, owner_user_id, email_message_id, binding_id,
    authorization_version, status, next_attempt_at, created_at, updated_at)
    VALUES (?, 'user-1', ?, 'binding', 1, 'pending', ?, ?, ?)`);
  queue.run('d1', 'telegram-inbound', now, now, now);
  queue.run('d2', 'other-inbound', now, now, now);
  const secret = 'synthetic-telegram-secret';
  const env = {
    ...baseEnv, TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
    TELEGRAM_WEBHOOK_SECRET: secret, TELEGRAM_BOT_USERNAME: 'flaremail_bot', APP_BASE_URL: 'http://127.0.0.1:8787',
    OUTBOUND_PROVIDER: 'resend', RESEND_API_KEY: 're_synthetic_key'
  };
  const identity = await resolveTelegramInteractionIdentity(resolveTelegramConfig(env));
  expect(identity).not.toBeNull();
  await saveTelegramWebhookIdentity(env.DB, 'user-1', identity!);

  type Payload = { text?: string; message_id?: number; reply_markup?: {
    force_reply?: boolean; inline_keyboard?: Array<Array<{ text: string; callback_data?: string }>>;
  } };
  type Shown = { id: number; payload: Payload };
  const shown: Shown[] = [];
  const submissions: { body: Record<string, unknown>; key: string | null }[] = [];
  let nextMessageId = 500;
  let failForceReply = false;
  const originalFetch = globalThis.fetch;
  const mock = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.resend.com' && url.pathname === '/emails') {
      submissions.push({ body: JSON.parse(String(init?.body)), key: new Headers(init?.headers).get('idempotency-key') });
      return Response.json({ id: `re_mock_${submissions.length}` });
    }
    if (url.hostname !== 'api.telegram.org') throw new Error('Unexpected transport');
    const method = url.pathname.split('/').at(-1);
    const payload = JSON.parse(String(init?.body)) as Payload;
    if (method === 'sendMessage' && payload.reply_markup?.force_reply && failForceReply) {
      failForceReply = false;
      return Response.json({ ok: false, error_code: 500 }, { status: 500 });
    }
    if (method === 'answerCallbackQuery') return Response.json({ ok: true, result: true });
    const id = method === 'sendMessage' ? nextMessageId++ : Number(payload.message_id);
    if (method === 'sendMessage' || method === 'editMessageText') shown.push({ id, payload });
    return Response.json({ ok: true, result: { message_id: id } });
  };
  globalThis.fetch = mock as typeof fetch;
  const privateChat = { id: 42, type: 'private' };
  const user = { id: 42, is_bot: false };
  const botMessage = (messageId: number) => ({
    message_id: messageId, date: 1_700_000_000, chat: privateChat, from: { id: 123456, is_bot: true }
  });
  async function receive(update: Record<string, unknown>) {
    const response = await telegramWebhook({
      request: new Request('http://127.0.0.1:8787/api/webhooks/telegram', {
        method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret }, body: JSON.stringify(update)
      }),
      platform: { env }
    } as unknown as Parameters<typeof telegramWebhook>[0]);
    expect(response.status).toBe(200);
  }
  const click = (updateId: number, message: Shown, label: string) => {
    const data = message.payload.reply_markup?.inline_keyboard?.flat().find((button) => button.text === label)?.callback_data;
    expect(data).toBeString();
    return receive({ update_id: updateId, callback_query: { id: `cb${updateId}`, from: user, data, message: botMessage(message.id) } });
  };
  const reply = (updateId: number, target: Shown, text: string) => receive({ update_id: updateId,
    message: { message_id: updateId, from: user, chat: privateChat, reply_to_message: botMessage(target.id), text }
  });

  try {
    expect((await dispatchTelegramOutbox(env, { fetchImpl: mock, limit: 1 })).sent).toBe(1);
    expect((await dispatchTelegramOutbox(env, { fetchImpl: mock, limit: 1, now: () => Date.now() + 2000 })).sent).toBe(1);
    const [first, second] = shown;
    await click(601, first, 'Quick reply');
    const firstPrompt = shown.at(-1)!;
    expect(firstPrompt.payload.reply_markup?.force_reply).toBe(true);
    expect(firstPrompt.payload.text).toContain('alias@second.test');
    await reply(602, second, 'Second synthetic reply.');
    const secondPreview = shown.at(-1)!;
    expect(secondPreview.payload.text).toContain('mail@example.test');
    await reply(603, firstPrompt, '/start is literal reply text.');
    const oldPreview = shown.at(-1)!;
    expect(oldPreview.payload.text).toContain('reply-to@example.test');
    expect(oldPreview.payload.text).toContain('/start is literal reply text.');
    expect(submissions).toHaveLength(0);

    failForceReply = true;
    await click(604, oldPreview, 'Continue editing');
    await click(605, oldPreview, 'Confirm send');
    expect(submissions).toHaveLength(0);
    await click(610, oldPreview, 'Continue editing');
    const editPrompt = shown.findLast(({ payload }) => payload.reply_markup?.force_reply)!;
    expect(editPrompt.id).not.toBe(firstPrompt.id);
    expect(editPrompt.payload.text).toContain('/start is literal reply text.');
    await reply(606, editPrompt, 'Edited synthetic reply.');
    const newPreview = shown.at(-1)!;
    await Promise.all([click(607, newPreview, 'Confirm send'), click(608, newPreview, 'Confirm send'), click(607, newPreview, 'Confirm send')]);
    await click(609, secondPreview, 'Confirm send');

    expect(submissions).toHaveLength(2);
    expect(submissions[0]).toMatchObject({ body: {
      from: 'Alias <alias@second.test>', to: ['Reply contact <reply-to@example.test>'], subject: 'Re: Schedule',
      text: 'Edited synthetic reply.\n\n-- Alias',
      headers: { 'In-Reply-To': '<latest@example.test>', References: '<root@example.test> <latest@example.test>' }
    } });
    expect(submissions[0]?.key).toStartWith('flaremail:send:user-1:telegram:');
    expect(submissions[1]?.body).toMatchObject({ to: ['Other <other@example.test>'], text: 'Second synthetic reply.\n\n-- Owner' });
    expect(database.query("SELECT folder FROM workspace_messages ORDER BY id").all()).toEqual([{ folder: 'sent' }, { folder: 'sent' }]);
    expect(shown.some(({ payload }) => payload.text?.includes('Resend accepted the submission'))).toBe(true);
    expect(shown.some(({ payload }) => payload.text === 'Delivered.')).toBe(false);
  } finally {
    globalThis.fetch = originalFetch;
    database.close();
  }
});
