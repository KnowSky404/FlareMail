import { expect, test } from 'bun:test';
import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { d1FreeLimits, d1StorageLimit, usageLevel } from '$lib/domain/cloudflare-usage';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { emailRoutingAccountId, emailRoutingToken, usageApiToken } from './cloudflare-credentials';
import { inferWorkersPlan, loadCloudflareUsage, readPlanMode, savePlanMode } from './cloudflare-usage';
import { GET, PATCH } from '../../routes/api/workspace/cloudflare-usage/+server';

const now = new Date('2026-12-07T23:45:00Z');
const accountId = 'a'.repeat(32);

function bindings() {
  return {
    DB: { prepare: () => ({ run: async () => ({ meta: { size_after: 450_000_000 } }) }) },
    BUCKET: { list: async () => ({ objects: [{ size: 4_000 }], truncated: true }) },
    CLOUDFLARE_USAGE_RESOURCES: { databaseId: 'project-database', bucketName: 'project-bucket' }
  } as unknown as CloudflareEnv;
}

function subscription(id: string, plan: string, state = 'Paid') {
  return { rate_plan: { id, public_name: plan }, state };
}

test('applies capacity and daily row thresholds at 80%, 90%, and 100%', () => {
  for (const limit of [d1StorageLimit.free, d1StorageLimit.paid, d1FreeLimits.reads, d1FreeLimits.writes]) {
    expect(usageLevel(limit * 0.8 - 1, limit)).toBe('normal');
    expect(usageLevel(limit * 0.8, limit)).toBe('warning');
    expect(usageLevel(limit * 0.9, limit)).toBe('critical');
    expect(usageLevel(limit, limit)).toBe('limit');
  }
});

test('uses Workers subscriptions and ignores unrelated Paid entries', () => {
  const other = [subscription('free', 'Cloudflare Free Plan'), subscription('r2_paid', 'R2 Paid')];
  expect(inferWorkersPlan({ success: true, result: other })).toBe('free');
  expect(inferWorkersPlan({ success: true, result: [...other, subscription('workers_paid', 'Workers Paid')] })).toBe('paid');
  expect(inferWorkersPlan({ success: true, result: [...other, subscription('workers_custom', 'Workers Custom')] })).toBeNull();
  expect(inferWorkersPlan({ success: true, result: [], result_info: { total_pages: 2 } })).toBeNull();
  expect(inferWorkersPlan({ success: false, result: [] })).toBeNull();
});

test('reads account and project analytics separately and omits secrets and resource identifiers', async () => {
  const env = { ...bindings(), FLAREMAIL_CLOUDFLARE_API_TOKEN: 'test-usage-secret', CLOUDFLARE_ACCOUNT_ID: accountId };
  const requests: string[] = [];
  const result = await loadCloudflareUsage(env, 'auto', now, async (url, init) => {
    expect(new URL(String(url)).origin).toBe('https://api.cloudflare.com');
    expect(init?.redirect).toBe('manual');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-usage-secret');
    if (!init?.body) return Response.json({ success: true, result: [] });
    const { query, variables } = JSON.parse(String(init.body));
    requests.push(query);
    expect(variables.account).toBe(accountId);
    if (query.includes('D1Usage')) {
      expect(variables).toMatchObject({ database: 'project-database', day: '2026-12-07' });
      return Response.json({ data: { viewer: { accounts: [{
        accountRows: [{ sum: { rowsRead: 4_000_000, rowsWritten: 90_000 } }],
        databaseRows: [{ sum: { rowsRead: 20, rowsWritten: 10 } }]
      }] } } });
    }
    expect(variables.bucket).toBe('project-bucket');
    return Response.json({ data: { viewer: { accounts: [{
      storage: [{ max: { payloadSize: 9_000_000_000 }, dimensions: { datetime: '2026-12-07T23:00:00Z' } }]
    }] } } });
  });
  expect(requests).toHaveLength(2);
  expect(result).toMatchObject({
    plan: 'free', analytics: 'available', d1Bytes: 450_000_000, resetsAt: '2026-12-08T00:00:00.000Z',
    d1Account: { reads: 4_000_000, writes: 90_000 }, d1Database: { reads: 20, writes: 10 },
    r2: { bytes: 9_000_000_000, partial: false, source: 'analytics' }
  });
  expect(JSON.stringify(result)).not.toMatch(/test-usage-secret|project-database|project-bucket/);
});

test('rejects provider redirects without forwarding the token or trusting their bodies', async () => {
  const env = { ...bindings(), FLAREMAIL_CLOUDFLARE_API_TOKEN: 'test', CLOUDFLARE_ACCOUNT_ID: accountId };
  const urls: string[] = [];
  const result = await loadCloudflareUsage(env, 'auto', now, async (url, init) => {
    urls.push(url);
    expect(init.redirect).toBe('manual');
    return new Response(JSON.stringify({ success: true, result: [] }), {
      status: 302,
      headers: { location: 'https://other.example.test/' }
    });
  });
  expect(urls).toHaveLength(3);
  expect(urls.every((url) => new URL(url).origin === 'https://api.cloudflare.com')).toBe(true);
  expect(result).toMatchObject({ plan: null, analytics: 'unavailable', d1Account: null, r2: { source: 'binding' } });
});

test('supports manual Paid and local storage when the token lacks analytics permissions', async () => {
  const env = { ...bindings(), CLOUDFLARE_API_TOKEN: 'test', CLOUDFLARE_ACCOUNT_ID: accountId };
  const paths: string[] = [];
  const result = await loadCloudflareUsage(env, 'paid', now, async (url) => {
    paths.push(new URL(String(url)).pathname);
    return new Response(null, { status: 403 });
  });
  expect(paths).toEqual(['/client/v4/graphql', '/client/v4/graphql']);
  expect(result).toMatchObject({
    plan: 'paid', analytics: 'unavailable', d1Bytes: 450_000_000, d1Account: null, d1Database: null,
    r2: { bytes: 4_000, partial: true, source: 'binding' }
  });
});

test('uses the shared token only for explicitly enabled Email Routing capabilities', () => {
  const old = {
    ...bindings(),
    CLOUDFLARE_API_TOKEN: 'legacy-analytics',
    CLOUDFLARE_EMAIL_ROUTING_READ_TOKEN: 'legacy-read',
    CLOUDFLARE_EMAIL_ROUTING_TOKEN: 'legacy-manage',
    MAIL_IDENTITY_ACCOUNT_ID: 'b'.repeat(32),
    CLOUDFLARE_ACCOUNT_ID: accountId
  };
  expect(usageApiToken(old)).toBe('legacy-analytics');
  expect(emailRoutingToken(old)).toBe('legacy-read');
  expect(emailRoutingToken(old, 'write')).toBe('legacy-manage');
  expect(emailRoutingAccountId(old)).toBe(old.MAIL_IDENTITY_ACCOUNT_ID);

  const shared = { ...old, FLAREMAIL_CLOUDFLARE_API_TOKEN: 'shared-token' };
  expect(usageApiToken(shared)).toBe('shared-token');
  expect(emailRoutingAccountId(shared)).toBe(accountId);
  expect(emailRoutingToken(shared)).toBeUndefined();
  expect(emailRoutingToken({ ...shared, FLAREMAIL_CLOUDFLARE_ROUTING_MODE: 'unknown' })).toBeUndefined();

  const read = { ...shared, FLAREMAIL_CLOUDFLARE_ROUTING_MODE: 'read' };
  expect(emailRoutingToken(read)).toBe('shared-token');
  expect(emailRoutingToken(read, 'write')).toBeUndefined();
  expect(emailRoutingToken({ ...old, FLAREMAIL_CLOUDFLARE_ROUTING_MODE: 'read' }, 'write')).toBeUndefined();
  expect(emailRoutingToken({ ...read, FLAREMAIL_CLOUDFLARE_API_TOKEN: '' }, 'write')).toBeUndefined();

  const manage = { ...shared, FLAREMAIL_CLOUDFLARE_ROUTING_MODE: 'manage' };
  expect(emailRoutingToken(manage, 'write')).toBe('shared-token');
  const preview = { ...manage, INBOUND_ROUTING_SCOPE: { environment: 'preview' as const, readOnly: true as const } };
  expect(usageApiToken(preview)).toBe('shared-token');
  expect(emailRoutingToken(preview)).toBeUndefined();
  expect(emailRoutingToken(preview, 'write')).toBeUndefined();

  const cutover = { ...manage, INBOUND_ROUTING_SCOPE: { environment: 'production' as const, readOnly: true as const } };
  expect(emailRoutingToken(cutover)).toBe('shared-token');
  expect(emailRoutingToken(cutover, 'write')).toBeUndefined();
});

test('validates Owner settings writes and preserves existing settings', async () => {
  using sqlite = new Database(':memory:');
  sqlite.exec(readFileSync(new URL('../../../schema.sql', import.meta.url), 'utf8'));
  sqlite.run("INSERT INTO workspace_settings (user_id, theme, settings_json) VALUES ('owner', 'dark', '{\"mailAi\":{\"enabled\":true}}')");
  const DB = { prepare: (sql: string) => {
    const query = sqlite.query(sql);
    const statement = {
      first: async () => query.get(),
      run: async () => query.run(),
      bind: (...values: SQLQueryBindings[]) => ({ first: async () => query.get(...values), run: async () => query.run(...values) })
    };
    return sql === 'SELECT 1' ? { run: async () => ({ meta: { size_after: 1 } }) } : statement;
  } } as unknown as D1Database;
  const url = new URL('https://mail.test/api/workspace/cloudflare-usage');
  const event = (owner: boolean, mode?: string) => ({
    url, platform: { env: { ...bindings(), DB } },
    locals: { workspaceSession: owner ? { userId: 'owner', storage: 'd1' } : null },
    request: new Request(url, mode ? { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode }) } : {})
  }) as never;
  expect((await GET(event(false))).status).toBe(401);
  expect((await PATCH(event(false, 'free'))).status).toBe(401);
  expect((await PATCH(event(true, 'enterprise'))).status).toBe(400);
  expect(await readPlanMode(DB, 'owner')).toBe('auto');
  expect((await PATCH(event(true, 'free'))).status).toBe(200);
  expect(await readPlanMode(DB, 'owner')).toBe('free');
  await savePlanMode(DB, 'new-owner', 'paid');
  expect(await readPlanMode(DB, 'new-owner')).toBe('paid');
  expect(sqlite.query("SELECT theme, settings_json AS settings FROM workspace_settings WHERE user_id = 'owner'").get())
    .toEqual({ theme: 'dark', settings: '{"mailAi":{"enabled":true},"cloudflarePlan":"free"}' });
});
