import { z } from 'zod';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { usageApiToken } from './cloudflare-credentials';
import { cloudflarePlanModes, type CloudflarePlanMode, type CloudflareUsage, type D1RowUsage, type WorkersPlan } from '$lib/domain/cloudflare-usage';

const planMode = z.enum(cloudflarePlanModes);
const usageCount = z.number().nonnegative();
const rowCounts = z.object({ rowsRead: usageCount, rowsWritten: usageCount });
const d1Groups = z.array(z.object({ sum: rowCounts }));
const r2Groups = z.array(z.object({
  max: z.object({ payloadSize: usageCount }),
  dimensions: z.object({ datetime: z.iso.datetime() })
}));
const subscriptions = z.object({
  success: z.literal(true),
  result: z.array(z.object({
    state: z.string(),
    rate_plan: z.object({ id: z.string(), public_name: z.string().optional() })
  })),
  result_info: z.object({ total_pages: z.number().optional() }).optional()
});
const analyticsEnvelope = z.object({
  data: z.object({ viewer: z.object({ accounts: z.array(z.record(z.string(), z.unknown())) }) })
});

const d1Query = `query D1Usage($account: string!, $database: string!, $day: Date!) {
  viewer {
    accounts(filter: {accountTag: $account}) {
      accountRows: d1AnalyticsAdaptiveGroups(limit: 1, filter: {date_geq: $day, date_leq: $day}) {
        sum { rowsRead rowsWritten }
      }
      databaseRows: d1AnalyticsAdaptiveGroups(limit: 1, filter: {databaseId: $database, date_geq: $day, date_leq: $day}) {
        sum { rowsRead rowsWritten }
      }
    }
  }
}`;

const r2Query = `query R2Usage($account: string!, $bucket: string!, $since: Time!, $until: Time!) {
  viewer {
    accounts(filter: {accountTag: $account}) {
      storage: r2StorageAdaptiveGroups(limit: 1, orderBy: [datetime_DESC],
        filter: {bucketName: $bucket, datetime_geq: $since, datetime_leq: $until}) {
        max { payloadSize }
        dimensions { datetime }
      }
    }
  }
}`;

export async function readPlanMode(db: D1Database, userId: string): Promise<CloudflarePlanMode> {
  const row = await db.prepare("SELECT json_extract(settings_json, '$.cloudflarePlan') AS mode FROM workspace_settings WHERE user_id = ?")
    .bind(userId).first<{ mode: unknown }>();
  return planMode.safeParse(row?.mode).data ?? 'auto';
}

export async function savePlanMode(db: D1Database, userId: string, mode: CloudflarePlanMode) {
  const now = new Date().toISOString();
  await db.prepare(`INSERT INTO workspace_settings (user_id, settings_json, updated_at)
    VALUES (?, json_object('cloudflarePlan', ?), ?)
    ON CONFLICT(user_id) DO UPDATE SET settings_json = json_set(workspace_settings.settings_json, '$.cloudflarePlan', ?),
      updated_at = excluded.updated_at`).bind(userId, mode, now, mode).run();
}

export function inferWorkersPlan(value: unknown): WorkersPlan | null {
  const parsed = subscriptions.safeParse(value);
  if (!parsed.success || (parsed.data.result_info?.total_pages ?? 1) > 1) return null;
  const workers = parsed.data.result.filter(({ rate_plan }) => [rate_plan.id, rate_plan.public_name]
    .some((name) => /^(?:cloudflare[ _-]+)?workers(?:[ _-]|$)/iu.test(name ?? '')));
  if (!workers.length) return 'free';
  if (workers.some(({ rate_plan, state }) => ['Paid', 'Provisioned', 'Trial'].includes(state)
    && [rate_plan.id, rate_plan.public_name].some((name) =>
      /^(?:cloudflare[ _-]+)?workers[ _-]+(?:paid|standard|bundled|unbound)$/iu.test(name ?? '')))) return 'paid';
  if (workers.every(({ rate_plan }) => [rate_plan.id, rate_plan.public_name].some((name) =>
    /^(?:cloudflare[ _-]+)?workers[ _-]+free$/iu.test(name ?? '')))) return 'free';
  return null;
}

function rows(value: unknown): D1RowUsage | null {
  const parsed = d1Groups.safeParse(value);
  if (!parsed.success) return null;
  const sum = parsed.data[0]?.sum;
  return { reads: sum?.rowsRead ?? 0, writes: sum?.rowsWritten ?? 0 };
}

export async function loadCloudflareUsage(
  env: CloudflareEnv,
  mode: CloudflarePlanMode,
  now = new Date(),
  fetcher: (input: string, init: RequestInit) => Promise<Response> = fetch
): Promise<CloudflareUsage> {
  const checkedAt = now.toISOString();
  const day = checkedAt.slice(0, 10);
  const resetsAt = new Date(Date.parse(day) + 86_400_000).toISOString();
  const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const token = usageApiToken(env);
  const configured = Boolean(token && accountId && /^[a-f0-9]{32}$/iu.test(accountId));
  const resources = env.CLOUDFLARE_USAGE_RESOURCES;

  async function cloudflare(path: string, body?: object): Promise<unknown> {
    if (!configured) return null;
    const response = await fetcher(`https://api.cloudflare.com/client/v4/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      // Workers' native fetch supports manual redirects; the status check rejects them.
      redirect: 'manual',
      signal: AbortSignal.timeout(5_000)
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    return response.json();
  }

  async function analytics(query: string, variables: object) {
    const payload = await cloudflare('graphql', { query, variables: { account: accountId, ...variables } });
    return analyticsEnvelope.safeParse(payload).data?.data.viewer.accounts[0];
  }

  async function readR2(): Promise<CloudflareUsage['r2']> {
    if (configured && resources?.bucketName) {
      const account = await analytics(r2Query, {
        bucket: resources.bucketName,
        since: new Date(now.getTime() - 2 * 86_400_000).toISOString(),
        until: checkedAt
      }).catch(() => undefined);
      const snapshot = r2Groups.safeParse(account?.storage).data?.[0];
      if (snapshot) return { bytes: snapshot.max.payloadSize, measuredAt: snapshot.dimensions.datetime, partial: false, source: 'analytics' };
    }
    if (!env.BUCKET) return null;
    const listed = await env.BUCKET.list({ limit: 1_000 });
    return { bytes: listed.objects.reduce((sum, object) => sum + object.size, 0), measuredAt: checkedAt, partial: listed.truncated, source: 'binding' };
  }

  const [plan, size, account, r2] = await Promise.all([
    mode === 'auto' ? cloudflare(`accounts/${accountId}/subscriptions`).then(inferWorkersPlan).catch(() => null) : mode,
    env.DB.prepare('SELECT 1').run().then(({ meta }) => usageCount.safeParse(meta.size_after).data ?? null).catch(() => null),
    configured && resources?.databaseId
      ? analytics(d1Query, { day, database: resources.databaseId }).catch(() => undefined)
      : undefined,
    readR2().catch(() => null)
  ]);
  const d1Account = rows(account?.accountRows);
  const d1Database = rows(account?.databaseRows);
  return {
    mode, plan, checkedAt, resetsAt, d1Bytes: size, d1Account, d1Database, r2,
    analytics: d1Account ? 'available' : configured ? 'unavailable' : 'unconfigured'
  };
}
