import { readCloudflareTarget, localStateArgs, executeD1 } from '../cloudflare-target';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createLocalCloudflareEnvironment } from '../cloudflare-environment';
import { performanceMarkerTable, readPerformanceRunId } from './performance-worker';

const root = resolve(import.meta.dir, '../..');
const localTarget = readCloudflareTarget('cloudflare.local.json');
const argument = (name: string, fallback: string) => {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
};

const port = argument('--port', '4173');
const performanceRunId = readPerformanceRunId();
const persistenceRoot = resolve(tmpdir(), performanceRunId ? 'flaremail-performance' : 'flaremail-e2e');
if (performanceRunId && process.argv.includes('--persist-to')) {
  throw new Error('Omit --persist-to for benchmark runs. The run ID selects an isolated state directory.');
}
const persistTo = performanceRunId
  ? join(persistenceRoot, performanceRunId)
  : resolve(argument('--persist-to', process.env.FLAREMAIL_E2E_STATE_DIR ?? join(persistenceRoot, 'state')));
const relativePersistencePath = relative(persistenceRoot, persistTo);
if (
  !relativePersistencePath ||
  relativePersistencePath.startsWith('..') ||
  isAbsolute(relativePersistencePath)
) {
  throw new Error(`Refusing to clear non-isolated E2E persistence path: ${persistTo}`);
}
const adminEmail = 'e2e-admin@flaremail.test';
const adminUsername = 'flower';
const adminPassword = 'FlareMail-E2E-password-2026!';
const mcpTest = process.env.FLAREMAIL_E2E_MCP === 'true';
const userId = mcpTest ? 'e2e:admin-user' : 'e2e-admin-user';
const inboxId = 'e2e-inbox-message';
const htmlInboxId = 'e2e-html-inbox-message';
const deepInboundId = 'e2e-deep-inbound-message';
const htmlCidKey = `inbound/2026-08-13/${htmlInboxId}/attachments/e2e-html-cid/logo.png`;
const rawKey = `inbound/2026-08-13/${htmlInboxId}/message.eml`;
const rawBytes = Buffer.from('From: sender@flaremail.test\r\nSubject: Local fixture\r\n\r\nSynthetic MIME\r\n');
const rawDigest = new Bun.CryptoHasher('sha256').update(rawBytes).digest('base64url');
const htmlCidBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const timestamp = '2026-08-13T08:00:00.000Z';
const identityCheckedAt = new Date().toISOString();
const webhookSecret = `whsec_${btoa('FlareMail E2E webhook secret 2026')}`;
const e2eEnvironment: Record<string, string | undefined> = {
  ...createLocalCloudflareEnvironment(),
  FLAREMAIL_CF_CONFIG: join(root, 'cloudflare.local.json'),
  FLAREMAIL_STATE_DIR: persistTo,
  FLAREMAIL_DEV_HOST: '127.0.0.1',
  FLAREMAIL_DEV_PORT: port,
  FLAREMAIL_E2E: 'true',
  FLAREMAIL_E2E_WEBHOOK_SECRET: webhookSecret
};

type Child = { exited: Promise<number>; kill: (signal?: string) => void };

async function run(command: string, args: string[]) {
  const child = Bun.spawn([command, ...args], {
    cwd: root,
    env: e2eEnvironment,
    stdout: 'inherit',
    stderr: 'inherit'
  });
  const exitCode = await child.exited;
  if (exitCode !== 0) throw new Error(`${command} ${args.join(' ')} exited with ${exitCode}`);
}

const sql = (value: string) => `'${value.replaceAll("'", "''")}'`;
const bulkInboxSeed = Array.from({ length: 45 }, (_, index) => {
  const ordinal = String(index + 1).padStart(2, '0');
  const id = `e2e-bulk-${ordinal}`;
  const sentAt = new Date(Date.parse(timestamp) - (index + 1) * 60_000).toISOString();
  return `INSERT OR IGNORE INTO workspace_messages (
    id, user_id, folder, from_name, from_email, to_name, to_email, subject, preview, body,
    sent_at, labels_json, is_read, is_starred, message_id, thread_key, direction, text_body,
    html_body, cc, dedupe_key, created_at, updated_at, recipient_address_id
  ) VALUES (
    ${sql(id)}, ${sql(userId)}, 'inbox', 'Bulk Sender', 'bulk@flaremail.test', 'E2E Administrator',
    ${sql(adminEmail)}, ${sql(`E2E Bulk ${ordinal}`)}, 'Paginated fixture', 'Paginated fixture body',
    ${sql(sentAt)}, '[]', ${index % 2}, 0, ${sql(`<${id}@flaremail.test>`)}, ${sql(`legacy:${id}`)},
    'inbound', 'Paginated fixture body', '', '', ${sql(`legacy:${id}`)}, ${sql(sentAt)}, ${sql(sentAt)},
    '00000000-0000-4000-8000-000000000021'
  );`;
}).join('\n');
const draftSubjects = [
  'E2E Existing Concurrent',
  'E2E Conflict Load',
  'E2E Conflict Copy',
  'E2E Conflict Overwrite',
  'E2E Mobile Existing'
];
if (mcpTest) draftSubjects.push(...Array.from({ length: 40 }, (_, index) => `E2E MCP filler draft ${index + 1}`));
const draftSeed = draftSubjects.map((subject, index) => `INSERT OR IGNORE INTO workspace_drafts (
  id, user_id, to_email, cc, subject, body, is_starred, created_at, updated_at
) VALUES (
  ${sql(`e2e-draft-${index + 1}`)}, ${sql(userId)}, 'draft-recipient@flaremail.test', '', ${sql(subject)},
  ${sql(`Initial body for ${subject}`)}, 0, ${sql(timestamp)}, ${sql(timestamp)}
);`).join('\n');

if (performanceRunId) {
  await mkdir(persistenceRoot, { recursive: true });
  await mkdir(persistTo);
} else {
  await rm(persistTo, { recursive: true, force: true });
}
if (mcpTest) {
  await mkdir(persistTo, { recursive: true });
  const key = join(persistTo, 'mcp-test-key.pem');
  const cert = join(persistTo, 'mcp-test-cert.pem');
  await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert]);
  e2eEnvironment.FLAREMAIL_E2E_TLS_KEY_FILE = key;
  e2eEnvironment.FLAREMAIL_E2E_TLS_CERT_FILE = cert;
}
await run('bun', ['run', 'build']);
await run('cf', ['d1', 'migrations', 'apply', localTarget.databaseId, '--dir', 'migrations', ...localStateArgs(persistTo)]);

const { hashPassword } = await import('../../src/lib/server/auth/password');
const credentialHash = await hashPassword(adminPassword);
const seed = `
INSERT OR IGNORE INTO workspace_users (
  id, login_email, name, role, email, company, location, timezone,
  forwarding_enabled, signature, incoming_sequence, created_at, updated_at
) VALUES (
  ${sql(userId)}, NULL, 'E2E Administrator', 'Owner', ${sql(adminEmail)},
  'FlareMail E2E', '', 'UTC', 1, '', 0, ${sql(timestamp)}, ${sql(timestamp)}
);
INSERT OR IGNORE INTO workspace_owner (singleton, user_id) VALUES (1, ${sql(userId)});
INSERT OR REPLACE INTO workspace_auth_credentials (user_id, username, credential_hash, updated_at)
VALUES (${sql(userId)}, ${sql(adminUsername)}, ${sql(credentialHash)}, ${sql(timestamp)});
INSERT OR IGNORE INTO mail_domains (
  id, owner_user_id, domain_name, cloudflare_zone_id, worker_name, enabled,
  resend_status, resend_sending_status, resend_checked_at, created_at, updated_at
) VALUES
  ('00000000-0000-4000-8000-000000000011', ${sql(userId)}, 'flaremail.test', 'e2e-zone-flaremail', 'flaremail', 1,
   'verified', 'enabled', ${sql(identityCheckedAt)}, ${sql(timestamp)}, ${sql(timestamp)}),
  ('00000000-0000-4000-8000-000000000012', ${sql(userId)}, 'example.test', 'e2e-zone-example', 'flaremail', 1,
   'verified', 'enabled', ${sql(identityCheckedAt)}, ${sql(timestamp)}, ${sql(timestamp)});
INSERT OR IGNORE INTO mail_addresses (
  id, owner_user_id, domain_id, email, local_part, display_name, receive_enabled,
  send_enabled, lifecycle_status, routing_state, routing_owner, is_default_sender,
  created_at, updated_at
) VALUES
  ('00000000-0000-4000-8000-000000000021', ${sql(userId)}, '00000000-0000-4000-8000-000000000011', ${sql(adminEmail)}, 'e2e-admin', 'E2E Administrator', 1,
   1, 'active', 'active', 'flaremail', 1, ${sql(timestamp)}, ${sql(timestamp)}),
  ('00000000-0000-4000-8000-000000000022', ${sql(userId)}, '00000000-0000-4000-8000-000000000011', 'support@flaremail.test', 'support', 'E2E Support', 1,
   1, 'active', 'active', 'flaremail', 0, ${sql(timestamp)}, ${sql(timestamp)}),
  ('00000000-0000-4000-8000-000000000023', ${sql(userId)}, '00000000-0000-4000-8000-000000000012', 'postmaster@example.test', 'postmaster', 'E2E Example', 1,
   1, 'active', 'active', 'flaremail', 0, ${sql(timestamp)}, ${sql(timestamp)});
INSERT OR IGNORE INTO workspace_settings (user_id, theme, settings_json, created_at, updated_at)
VALUES (${sql(userId)}, 'system', '{}', ${sql(timestamp)}, ${sql(timestamp)});
INSERT OR IGNORE INTO workspace_messages (
  id, user_id, folder, from_name, from_email, to_name, to_email, subject, preview, body,
  sent_at, labels_json, is_read, is_starred, message_id, thread_key, direction,
  text_body, html_body, cc, dedupe_key, created_at, updated_at, recipient_address_id
) VALUES (
  ${sql(inboxId)}, ${sql(userId)}, 'inbox', 'E2E Sender', 'sender@flaremail.test',
  'E2E Administrator', ${sql(adminEmail)}, 'E2E Inbox Welcome',
  'A deterministic local inbox message for browser tests.',
  'This message is seeded in the isolated local D1 database.', ${sql(timestamp)}, '[]', 0, 0,
  '<e2e-inbox-message@flaremail.test>', 'legacy:e2e-inbox-message', 'inbound',
  'This message is seeded in the isolated local D1 database.', '', '', ${sql(`legacy:${inboxId}`)},
  ${sql(timestamp)}, ${sql(timestamp)}, '00000000-0000-4000-8000-000000000021'
);
INSERT OR IGNORE INTO email_messages (
  id, message_id, "from", "to", subject, "timestamp", snippet, raw_key, raw_size,
  direction, text_body, html_body, cc, to_json, cc_json, reply_to_json, return_path,
  delivered_to, headers_json, authentication_results_json, dedupe_key, owner_user_id, created_at,
  mail_domain_id, mail_address_id, recipient_status
) VALUES (
  ${sql(htmlInboxId)}, '<e2e-html-inbox-message@flaremail.test>',
  'HTML Safety Sender <html-sender@flaremail.test>', ${sql(adminEmail)}, 'E2E HTML Safety',
  ${sql(timestamp)}, 'A malicious HTML fixture for isolated browser QA.', ${sql(rawKey)}, ${rawBytes.byteLength},
  'inbound', 'Safe HTML fixture text fallback.',
  ${sql('<style>body{color:white;background-color:#111}div{padding:20px}.cascade-cell{color:white;background:#111 url(https://tracker.example/fallback.png)}.newsletter{width:600px;max-width:100%;background:url(https://tracker.example/css.png);background-color:#f1f5f9}.newsletter td{padding:24px;color:#243247}@media screen and (max-width:480px){.newsletter{width:100%!important}.newsletter td{padding:12px}}</style><table class="newsletter" cellpadding="0" cellspacing="0" role="presentation"><tr><td><p onclick="alert(1)"><strong>Safe HTML fixture</strong> <a href="https://example.com/login">https://different.example/login</a></p><script>alert(1)</script><img src="cid:e2e-logo@flaremail.test" alt="inline logo"><img src="https://tracker.example/pixel.png" alt="tracking pixel"><img src="http://insecure.example/pixel.png" alt="insecure pixel"></td></tr></table><table><div><table></table></div></table><p id="table-recovery">Table recovery fixture</p><div id="root-cascade" style="width:100%;box-sizing:border-box">Root color fixture</div><table><tr><td class="cascade-cell" bgcolor="#fff">Legacy hint fixture</td><td id="legacy-hex" bgcolor="000000" style="color:white">Legacy hex</td></tr></table>')},
  'Team <team@flaremail.test>',
  ${sql(JSON.stringify([{ name: 'E2E Administrator', email: adminEmail }, { name: 'Observer', email: 'observer@flaremail.test' }]))},
  ${sql(JSON.stringify([{ name: 'Team', email: 'team@flaremail.test' }]))},
  ${sql(JSON.stringify([{ name: 'Support', email: 'support@flaremail.test' }]))},
  'bounce@flaremail.test', ${sql(adminEmail)},
  ${sql(JSON.stringify([{ name: 'authentication-results', value: 'mx.flaremail.test; spf=pass; dkim=pass; dmarc=pass' }]))},
  ${sql(JSON.stringify([{ method: 'spf', result: 'pass' }, { method: 'dkim', result: 'pass' }, { method: 'dmarc', result: 'pass' }]))},
  ${sql(`sha256:${rawDigest}:to:${adminEmail}`)}, ${sql(userId)}, ${sql(timestamp)},
  '00000000-0000-4000-8000-000000000011', '00000000-0000-4000-8000-000000000021', 'managed'
);
${process.env.FLAREMAIL_E2E_MCP === 'true' ? `
INSERT OR IGNORE INTO email_messages (id, "from", "to", subject, "timestamp", raw_key, text_body, owner_user_id)
VALUES ('e2e-mcp-escaped-body', 'sender@flaremail.test', ${sql(adminEmail)}, 'E2E MCP escaped body',
  ${sql(timestamp)}, 'e2e/mcp-escaped-body.eml', 'Escaped body: ' || replace(hex(zeroblob(6000)), '0', char(1)), ${sql(userId)});
` : ''}
INSERT OR IGNORE INTO email_messages (
  id, message_id, "from", "to", subject, "timestamp", snippet, raw_key, raw_size,
  direction, text_body, html_body, dedupe_key, owner_user_id, created_at
) VALUES (
  ${sql(deepInboundId)}, '<e2e-deep-inbound-message@flaremail.test>',
  'Older Sender <older-sender@flaremail.test>', ${sql(adminEmail)}, 'E2E Deep Link Target',
  '2026-08-01T08:00:00.000Z', 'An older inbound message used by deep-link browser QA.',
  'e2e/deep-inbound.eml', 256, 'inbound',
  'This older inbound message must open directly from its URL.', '', ${sql(`legacy:${deepInboundId}`)}, ${sql(userId)},
  '2026-08-01T08:00:00.000Z'
);
INSERT OR IGNORE INTO workspace_attachments (
  id, user_id, message_id, filename, content_type, size, inline, content_id, r2_key, sha256, disposition, updated_at
) VALUES (
  'e2e-html-cid', ${sql(userId)}, ${sql(htmlInboxId)}, 'logo.png', 'image/png',
  ${htmlCidBytes.byteLength}, 1, '<e2e-logo@flaremail.test>', ${sql(htmlCidKey)}, ${sql(new Bun.CryptoHasher('sha256').update(htmlCidBytes).digest('hex'))}, 'inline', '2026-08-13T00:00:00.000Z'
);
${bulkInboxSeed}
INSERT OR IGNORE INTO workspace_messages (
  id, user_id, folder, from_name, from_email, to_name, to_email, subject, preview, body,
  sent_at, labels_json, is_read, is_starred, message_id, thread_key, direction,
  text_body, html_body, cc, dedupe_key, created_at, updated_at, sender_address_id
) VALUES (
  'e2e-sent-message', ${sql(userId)}, 'sent', 'E2E Administrator', ${sql(adminEmail)},
  'Recipient', 'recipient@flaremail.test', 'E2E Seeded Sent', 'Seeded sent preview', 'Seeded sent body',
  ${sql(timestamp)}, '[]', 1, 0, '<e2e-sent-message@flaremail.test>', 'legacy:e2e-sent-message',
  'outbound', 'Seeded sent body', '', '', 'legacy:e2e-sent-message', ${sql(timestamp)}, ${sql(timestamp)},
  '00000000-0000-4000-8000-000000000021'
);
INSERT OR IGNORE INTO workspace_delivery_statuses (
  message_id, user_id, status, attempts, idempotency_key, provider, provider_message_id,
  last_error, submitted_at, sent_at, last_event, last_event_at, created_at, updated_at
) VALUES (
  'e2e-sent-message', ${sql(userId)}, 'sent', 1, 'e2e-sent-message-delivery', 'demo',
  'demo-e2e-sent-message', '', ${sql(timestamp)}, ${sql(timestamp)}, 'email.sent', ${sql(timestamp)},
  ${sql(timestamp)}, ${sql(timestamp)}
);
INSERT OR IGNORE INTO workspace_outbound_receipts (
  message_id, user_id, provider, result_kind, remote_status, response_preview,
  last_event, last_event_at, created_at, updated_at
) VALUES (
  'e2e-sent-message', ${sql(userId)}, 'demo', 'accepted', 202, 'Synthetic E2E delivery receipt.',
  'email.sent', ${sql(timestamp)}, ${sql(timestamp)}, ${sql(timestamp)}
);
${draftSeed}
${mcpTest ? `INSERT INTO workspace_drafts (id, user_id, to_email, subject, body, created_at, updated_at)
  VALUES ('e2e-mcp-older-draft', ${sql(userId)}, 'draft-recipient@flaremail.test', 'E2E MCP older draft',
    'This draft is older than the first Drafts page.', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');` : ''}
${performanceRunId ? `CREATE TABLE ${performanceMarkerTable} (id TEXT NOT NULL PRIMARY KEY);
INSERT INTO ${performanceMarkerTable} (id) VALUES (${sql(performanceRunId)});` : ''}
`;

await executeD1({ config: 'cloudflare.local.json', persistTo }, seed);

const rawFile = join(persistTo, 'message.eml');
await Bun.write(rawFile, rawBytes);
await run('cf', ['r2', 'objects', 'put', rawKey, '--bucket-name', localTarget.bucket, '--file', rawFile, '--content-type', 'message/rfc822', ...localStateArgs(persistTo)]);

const htmlCidFile = join(persistTo, 'html-cid.png');
await Bun.write(htmlCidFile, htmlCidBytes);
await run('cf', ['r2', 'objects', 'put', htmlCidKey, '--bucket-name', localTarget.bucket, '--file', htmlCidFile, '--content-type', 'image/png', ...localStateArgs(persistTo)]);

const inboxText = join(persistTo, 'inbox-v3.txt');
await Bun.write(inboxText, 'Inbox v3 合成文本');
await run('cf', ['r2', 'objects', 'put', 'inbound/2026-08-13/e2e-v3/attachments/e2e-text/file.txt',
  '--bucket-name', localTarget.bucket, '--file', inboxText, '--content-type', 'text/plain', ...localStateArgs(persistTo)]);

// Disposable synthetic fixture for this loopback Worker only. Leave the
// checked-in target, build and local resource commands unconfigured.
const fixturePath = join(persistTo, 'e2e-search-fixture.json');
const withSearchKey = !performanceRunId && !mcpTest && process.env.FLAREMAIL_E2E_NO_SEARCH_KEY !== 'true';
if (withSearchKey) {
  await writeFile(fixturePath, JSON.stringify({
    ...localTarget, vars: { ...localTarget.vars, SEARCH_PROOF_SIGNING_KEY: randomBytes(32).toString('hex') }
  }), { mode: 0o600, flag: 'wx' });
  e2eEnvironment.FLAREMAIL_CF_CONFIG = fixturePath;
}
const worker = Bun.spawn(
  ['cf', 'dev', '--mode', 'development'],
  {
    cwd: join(root, 'worker'),
    env: e2eEnvironment,
    stdout: 'inherit', stderr: 'inherit'
  }
) as unknown as Child;

const stop = () => worker.kill('SIGTERM');
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
process.on('exit', stop);
await worker.exited;
if (withSearchKey) await rm(fixturePath, { force: true });
