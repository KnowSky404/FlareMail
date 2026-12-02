import { expect, test } from 'bun:test';
import { toInboundMessageId } from '$lib/domain/mail';
import { prepareBodyObject } from '$lib/server/body';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { insertBodyObject } from '$lib/server/db/body';
import { createMailLabel, setMailMessageLabel } from '$lib/server/db/labels';
import { addBlockedSender, removeBlockedSender } from '$lib/server/db/blocked-senders';
import { findTelegramBinding, saveTelegramWebhookIdentity, updateTelegramSettings } from '$lib/server/db/telegram';
import {
  isTelegramInteractionAuthorized, telegramInteractionScope, telegramMutationAuthorizationPredicate
} from '$lib/server/db/telegram-interactions';
import { openMcpTestDatabase } from '$lib/server/mcp/d1.test-fixture';
import type { WorkspaceContext } from '$lib/server/workspace/shared';
import { mutateWorkspaceMailbox } from '$lib/server/workspace/mailbox';
import { changeMailboxCategories } from '$lib/server/workspace/categories';
import {
  getTelegramSenderStatus, listTelegramMailLabels, mutateTelegramMail, readTelegramBodyPage, readTelegramMail, type TelegramMailMutation
} from './mail-actions';

const timestamp = '2026-11-23T12:00:00.000Z';
const mailId = toInboundMessageId('inbound');
const workspace: WorkspaceContext = {
  id: 'telegram-test', userId: 'owner', storage: 'd1', incomingSequence: 0, createdAt: timestamp, updatedAt: timestamp,
  profile: { name: 'Owner', email: 'owner@example.test', role: 'Owner', company: '', location: '', timezone: 'UTC', forwardingEnabled: false, signature: '' }
};

function openMailFixture(text = 'Inline mail', html = '<p>HTML alternative</p>') {
  const fixture = openMcpTestDatabase();
  const { database, db } = fixture;
  database.query(`INSERT INTO email_messages (id, owner_user_id, "from", "to", subject, "timestamp", text_body, html_body, raw_key)
    VALUES ('inbound', 'owner', 'Sender <Sales@example.test>', 'delivery@example.test', 'Meeting', ?, ?, ?, 'raw/demo.eml')`)
    .run(timestamp, text, html);
  const env = { DB: db } as CloudflareEnv;
  return { ...fixture, env };
}

test('paginates bounded inline text without splitting surrogate pairs or marking mail read', async () => {
  const source = 'a'.repeat(3499) + '🙂' + 'b'.repeat(24_000);
  using fixture = openMailFixture(source);
  const { env, database } = fixture;
  const first = await readTelegramBodyPage(env, workspace, mailId, 0);
  expect(first).toMatchObject({ text: 'a'.repeat(3499), page: 0, totalPages: 8, truncated: true });
  expect((await readTelegramBodyPage(env, workspace, mailId, 1)).text.startsWith('🙂b')).toBe(true);
  await expect(readTelegramBodyPage(env, workspace, mailId, 8)).rejects.toMatchObject({ code: 'TELEGRAM_PAGE_INVALID' });
  expect(database.query('SELECT * FROM workspace_email_states').all()).toEqual([]);
});

test('reads plain text from an owned integrity-checked R2 body and refuses quarantine and foreign mail', async () => {
  using fixture = openMailFixture();
  const { env, database } = fixture;
  const body = (await prepareBodyObject('email_message', 'inbound', 'Canonical text', '<p>Alternative</p>', { force: true }))!;
  await insertBodyObject(env.DB, {
    id: body.id, owner_user_id: 'owner', entity_type: 'email_message', entity_id: 'inbound',
    r2_key: body.key, size_bytes: body.sizeBytes, sha256: body.sha256, text_bytes: body.textBytes,
    html_bytes: body.htmlBytes, createdAt: timestamp
  }).run();
  database.query("UPDATE email_messages SET body_object_id = ? WHERE id = 'inbound'").run(body.id);
  let reads = 0;
  env.BUCKET = {
    get: async (key: string) => {
      reads++;
      return key === body.key ? { size: body.sizeBytes, arrayBuffer: async () => body.bytes.buffer } : null;
    }
  } as R2Bucket;
  const other = { ...workspace, userId: 'other' };
  await expect(readTelegramBodyPage(env, other, mailId, 0)).rejects.toMatchObject({ status: 404 });
  expect(await readTelegramMail(env, other, mailId)).toBeNull();
  expect(reads).toBe(0);
  expect(await readTelegramBodyPage(env, workspace, mailId, 0)).toMatchObject({ text: 'Canonical text', truncated: false });

  database.query('UPDATE mail_body_objects SET sha256 = ? WHERE id = ?').run('0'.repeat(64), body.id);
  await expect(readTelegramBodyPage(env, workspace, mailId, 0)).rejects.toThrow('BODY_OBJECT_INTEGRITY');
  database.query(`INSERT INTO workspace_email_states (id, user_id, email_message_id, quarantined_at)
    VALUES ('state', 'owner', 'inbound', ?)`).run(timestamp);
  expect(await readTelegramMail(env, workspace, mailId)).toBeNull();
  await expect(readTelegramBodyPage(env, workspace, mailId, 0)).rejects.toMatchObject({ status: 404 });
  expect(reads).toBe(2);
});

test('extracts visible text from HTML without retaining scripts or resource URLs', async () => {
  using fixture = openMailFixture('', '<p>Account &amp; notes</p><script>hidden()</script><img src="https://tracker.example.test/a.jpg">');
  expect(await readTelegramBodyPage(fixture.env, workspace, mailId, 0)).toEqual({
    text: 'Account & notes', truncated: false, page: 0, totalPages: 1
  });
});

test('shares explicit organization state with Web services, paginates labels, and restores a specific trash entry', async () => {
  using fixture = openMailFixture();
  const { env, database } = fixture;
  await expect(mutateTelegramMail(env, { ...workspace, userId: 'other' }, mailId, { kind: 'trash' })).rejects.toMatchObject({ status: 404 });
  const initial = (await readTelegramMail(env, workspace, mailId))!;
  expect(initial).toMatchObject({ trashed: false, message: { read: false, starred: false, inboxCategory: 'primary' } });
  expect(await mutateTelegramMail(env, workspace, mailId, { kind: 'read', enabled: true }, undefined, initial.version))
    .toMatchObject({ message: { read: true } });
  await expect(mutateTelegramMail(env, workspace, mailId, { kind: 'read', enabled: false }, undefined, initial.version))
    .rejects.toMatchObject({ code: 'MAILBOX_STATE_CHANGED' });
  expect(await mutateTelegramMail(env, workspace, mailId, { kind: 'read', enabled: false })).toMatchObject({ message: { read: false } });
  expect(await mutateTelegramMail(env, workspace, mailId, { kind: 'star', enabled: true })).toMatchObject({ message: { starred: true } });
  expect(await mutateTelegramMail(env, workspace, mailId, { kind: 'archive', enabled: true })).toMatchObject({ message: { archivedAt: expect.any(String) } });
  await expect(mutateTelegramMail(env, workspace, mailId, {
    kind: 'category', category: 'promotions', fromCategory: 'primary', fromOverride: null
  })).rejects.toMatchObject({ code: 'MAILBOX_STATE_CHANGED' });
  expect(await mutateTelegramMail(env, workspace, mailId, { kind: 'archive', enabled: false })).toMatchObject({ message: { archivedAt: null } });
  expect(await mutateTelegramMail(env, workspace, mailId, { kind: 'star', enabled: false })).toMatchObject({ message: { starred: false } });

  const labels = [];
  for (let index = 0; index < 10; index++) labels.push(await createMailLabel(env.DB, workspace.userId, `Tag ${index}`));
  const first = labels[0]!;
  const last = labels[9]!;
  await mutateTelegramMail(env, workspace, mailId, { kind: 'label', labelId: first.id, enabled: true });
  await mutateTelegramMail(env, workspace, mailId, { kind: 'label', labelId: last.id, enabled: true });
  expect((await listTelegramMailLabels(env, workspace, mailId, 0)).items[0]).toMatchObject({ id: first.id, enabled: true });
  expect(await listTelegramMailLabels(env, workspace, mailId, 1)).toMatchObject({
    totalPages: 2, items: [{ enabled: false }, { id: last.id, enabled: true }]
  });
  await mutateTelegramMail(env, workspace, mailId, { kind: 'label', labelId: first.id, enabled: false });
  expect(database.query('SELECT label_id FROM mail_message_labels').all()).toEqual([{ label_id: last.id }]);

  const trashed = await mutateTelegramMail(env, workspace, mailId, { kind: 'trash' });
  if (!trashed?.trashed) throw new Error('Expected restorable Telegram trash state');
  expect(trashed.message).toBeNull();
  await expect(readTelegramBodyPage(env, workspace, mailId, 0)).rejects.toMatchObject({ status: 404 });
  await expect(mutateTelegramMail(env, workspace, mailId, { kind: 'restore', deletedAt: timestamp })).rejects.toMatchObject({ status: 409 });
  expect(await mutateTelegramMail(env, workspace, mailId, { kind: 'restore', deletedAt: trashed.deletedAt }))
    .toMatchObject({ trashed: false, message: { id: mailId } });
});

test('rechecks permission and rejects intervening Web changes at the D1 write', async () => {
  using fixture = openMailFixture();
  const { env } = fixture;
  await expect(mutateTelegramMail(env, workspace, mailId, { kind: 'star', enabled: true }, async () => {
    throw new Error('permission revoked');
  })).rejects.toThrow('permission revoked');
  expect((await readTelegramMail(env, workspace, mailId))?.message?.starred).toBe(false);
  await expect(mutateTelegramMail(env, workspace, mailId, { kind: 'star', enabled: true }, async () => {
    await mutateWorkspaceMailbox(env, workspace, {
      action: 'archive', messageIds: [mailId], scope: { section: 'inbox', identityFilter: null, threadScope: 'selected' }
    });
  })).rejects.toMatchObject({ code: 'MAILBOX_STATE_CHANGED' });
  expect((await readTelegramMail(env, workspace, mailId))?.message).toMatchObject({ starred: false, archivedAt: expect.any(String) });
});

test('keeps a newer Web manual category and restores automatic classification explicitly', async () => {
  using fixture = openMailFixture();
  const { env, database } = fixture;
  await expect(mutateTelegramMail(env, workspace, mailId, {
    kind: 'category', category: 'promotions', fromCategory: 'primary', fromOverride: null
  }, async () => {
    // The effective category stays the same, but the newer manual override must win.
    await changeMailboxCategories(env, workspace, {
      ids: [mailId], category: 'primary', scope: { section: 'inbox', identityFilter: null, category: 'primary' }
    });
  })).rejects.toMatchObject({ code: 'MAILBOX_STATE_CHANGED' });
  const original = (await readTelegramMail(env, workspace, mailId))!.message;
  expect(original).toMatchObject({ inboxCategory: 'primary', inboxCategoryOverride: 'primary' });
  expect(await mutateTelegramMail(env, workspace, mailId, {
    kind: 'category', category: 'security', fromCategory: 'primary', fromOverride: 'primary'
  })).toMatchObject({ message: { inboxCategory: 'security', inboxCategoryOverride: 'security' } });
  database.exec("UPDATE email_messages SET ai_inbox_category = 'updates' WHERE id = 'inbound'");
  expect((await readTelegramMail(env, workspace, mailId))?.message?.inboxCategory).toBe('security');
  expect(await mutateTelegramMail(env, workspace, mailId, {
    kind: 'category', category: null, fromCategory: 'security', fromOverride: 'security'
  })).toMatchObject({ message: { inboxCategory: 'updates', inboxCategoryOverride: null } });
});

test('validates the confirmed normalized From and rejects a concurrent loss of target access', async () => {
  using fixture = openMailFixture();
  const { env } = fixture;
  expect(await getTelegramSenderStatus(env, workspace, mailId)).toEqual({ address: 'sales@example.test', blocked: false, blockedAt: null });
  await expect(mutateTelegramMail(env, workspace, mailId, {
    kind: 'block', address: 'reply-to@example.test', enabled: true
  })).rejects.toMatchObject({ code: 'MAILBOX_STATE_CHANGED' });
  await mutateTelegramMail(env, workspace, mailId, { kind: 'block', address: 'sales@example.test', enabled: true });
  expect(await getTelegramSenderStatus(env, workspace, mailId)).toMatchObject({ address: 'sales@example.test', blocked: true, blockedAt: expect.any(String) });
  await expect(mutateTelegramMail(env, workspace, mailId, {
    kind: 'block', address: 'sales@example.test', enabled: false
  }, async () => { await mutateTelegramMail(env, workspace, mailId, { kind: 'trash' }); }))
    .rejects.toMatchObject({ code: 'MAILBOX_STATE_CHANGED' });
  expect(fixture.database.query('SELECT email FROM blocked_senders').all()).toEqual([{ email: 'sales@example.test' }]);
});

test.each(['read', 'category', 'label-add', 'label-remove', 'block', 'unblock', 'trash', 'restore'] as const)(
  'D1 rejects %s when Telegram permission is revoked after preflight and before the write',
  async (operation) => {
    using fixture = openMailFixture();
    const { env, database } = fixture;
    const identity = 'synthetic-bot-identity';
    database.query(`INSERT INTO workspace_telegram_bindings
      (user_id, binding_id, state, telegram_user_id, telegram_chat_id, enabled, privacy_mode, summary_enabled,
       authorization_version, interaction_enabled, organize_enabled, block_sender_enabled, created_at, updated_at)
      VALUES ('owner', 'binding', 'active', '42', '42', 1, 0, 0, 1, 1, 1, 1, ?, ?)`).run(timestamp, timestamp);
    await saveTelegramWebhookIdentity(env.DB, workspace.userId, identity);
    const resolveScope = async () => telegramInteractionScope((await findTelegramBinding(env.DB, workspace.userId))!, identity)!;
    const label = await createMailLabel(env.DB, workspace.userId, 'Synthetic tag');
    let action: TelegramMailMutation;
    switch (operation) {
      case 'category':
        action = { kind: 'category', category: 'security', fromCategory: 'primary', fromOverride: null };
        break;
      case 'label-add':
      case 'label-remove':
        action = { kind: 'label', labelId: label.id, enabled: operation === 'label-add' };
        if (!action.enabled) await mutateTelegramMail(env, workspace, mailId, { ...action, enabled: true });
        break;
      case 'block':
      case 'unblock':
        action = { kind: 'block', address: 'sales@example.test', enabled: operation === 'block' };
        if (!action.enabled) await mutateTelegramMail(env, workspace, mailId, { ...action, enabled: true });
        break;
      case 'restore': {
        const trashed = await mutateTelegramMail(env, workspace, mailId, { kind: 'trash' });
        if (!trashed?.trashed) throw new Error('Expected a trashed fixture');
        action = { kind: 'restore', deletedAt: trashed.deletedAt };
        break;
      }
      case 'trash':
        action = { kind: 'trash' };
        break;
      case 'read':
        action = { kind: 'read', enabled: true };
        break;
    }
    const affectedData = () => [
      database.query('SELECT * FROM workspace_email_states').all(),
      database.query('SELECT * FROM blocked_senders').all(),
      database.query('SELECT * FROM mail_message_labels').all(),
      database.query('SELECT inbox_category_v2 FROM email_messages').all()
    ];
    const before = affectedData();
    const capability = action.kind === 'block' ? 'block' : 'organize';
    const scope = await resolveScope();
    const writeAuthorization = telegramMutationAuthorizationPredicate(scope, capability);
    const stateVersion = (await readTelegramMail(env, workspace, mailId))!.version;
    let revoked = false;
    await expect(mutateTelegramMail(env, workspace, mailId, action, async () => {
      expect(await isTelegramInteractionAuthorized(env.DB, scope, capability)).toBe(true);
      await updateTelegramSettings(env.DB, workspace.userId, capability === 'block' ? { blockSenderEnabled: false } : { organizeEnabled: false });
      revoked = true;
    }, stateVersion, writeAuthorization)).rejects.toMatchObject({ code: 'MAILBOX_STATE_CHANGED' });
    expect(revoked).toBe(true);
    expect(affectedData()).toEqual(before);
    await updateTelegramSettings(env.DB, workspace.userId, capability === 'block' ? { blockSenderEnabled: true } : { organizeEnabled: true });
    const newAuthorization = telegramMutationAuthorizationPredicate(await resolveScope(), capability);
    await mutateTelegramMail(env, workspace, mailId, action, undefined, stateVersion, newAuthorization);
    expect(affectedData()).not.toEqual(before);
  }
);

test('stale Telegram removals preserve a sender rule or label link recreated by Web before the write', async () => {
  using fixture = openMailFixture();
  const { env, database } = fixture;
  const sender = 'sales@example.test';
  const target = { kind: 'inbound', id: 'inbound' } as const;
  const label = await createMailLabel(env.DB, workspace.userId, 'Recreated tag');
  const stateVersion = (await readTelegramMail(env, workspace, mailId))!.version;

  await addBlockedSender(env.DB, workspace.userId, sender);
  const originalBlock = (await getTelegramSenderStatus(env, workspace, mailId))!;
  await expect(mutateTelegramMail(env, workspace, mailId, {
    kind: 'block', address: sender, enabled: false, blockedAt: originalBlock.blockedAt
  }, async () => {
    await removeBlockedSender(env.DB, workspace.userId, sender);
    await addBlockedSender(env.DB, workspace.userId, sender);
    database.query('UPDATE blocked_senders SET created_at = ?').run(timestamp);
  }, stateVersion)).rejects.toMatchObject({ code: 'MAILBOX_STATE_CHANGED' });
  const currentBlock = (await getTelegramSenderStatus(env, workspace, mailId))!;
  expect(currentBlock).toMatchObject({ blocked: true, blockedAt: timestamp });

  await setMailMessageLabel(env.DB, workspace.userId, label.id, target, true);
  const originalLink = (await listTelegramMailLabels(env, workspace, mailId, 0)).items[0]!;
  await expect(mutateTelegramMail(env, workspace, mailId, {
    kind: 'label', labelId: label.id, enabled: false, linkedAt: originalLink.linkedAt
  }, async () => {
    await setMailMessageLabel(env.DB, workspace.userId, label.id, target, false);
    await setMailMessageLabel(env.DB, workspace.userId, label.id, target, true);
    database.query('UPDATE mail_message_labels SET created_at = ?').run(timestamp);
  }, stateVersion)).rejects.toMatchObject({ code: 'MAILBOX_STATE_CHANGED' });
  const currentLink = (await listTelegramMailLabels(env, workspace, mailId, 0)).items[0]!;
  expect(currentLink).toMatchObject({ id: label.id, linkedAt: timestamp, enabled: true });
  expect((await readTelegramMail(env, workspace, mailId))!.version).toBe(stateVersion);

  await mutateTelegramMail(env, workspace, mailId, {
    kind: 'block', address: sender, enabled: false, blockedAt: currentBlock.blockedAt
  }, undefined, stateVersion);
  await mutateTelegramMail(env, workspace, mailId, {
    kind: 'label', labelId: label.id, enabled: false, linkedAt: currentLink.linkedAt
  }, undefined, stateVersion);
  expect((await getTelegramSenderStatus(env, workspace, mailId))?.blockedAt).toBeNull();
  expect((await listTelegramMailLabels(env, workspace, mailId, 0)).items[0]?.linkedAt).toBeNull();
});
