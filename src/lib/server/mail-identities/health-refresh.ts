import { emailRoutingToken } from '$lib/server/cloudflare-credentials';
import { isFlareMailManagedWorkerRule, isExactRecipientRule, CloudflareEmailRoutingClient, CloudflareEmailRoutingError, type CloudflareCatchAll, type CloudflareEmailRoutingRule } from '$lib/server/cloudflare-email-routing';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { mailHealthNextCheckAt, PREVIEW_CATCH_ALL_CRON_VERIFIED, PREVIEW_CATCH_ALL_ERROR_PREFIX, previewCatchAllError, TRANSIENT_CLOUDFLARE_HEALTH_ERRORS } from '$lib/domain/mail/health';
import { normalizeMailDomain } from './validation';
import { catchAllOwnershipError, filterOwnedMailboxes, hasProductionCatchAllObserver, hasWorkerMappingConflict } from './ownership';
import { canSendFromResendDomain, getExactResendDomain, ResendDomainError, type ResendDomainStatus } from '$lib/server/resend-domains';
import { ApiError } from '$lib/server/http/api';
import { readInboundRouting } from '$lib/server/inbound/routing-ownership';

const providerLeaseMs = 90 * 1000;
const maxDomainsPerProvider = 1;
const candidateReadLimit = 10;

type CatchAllTarget = 'unknown' | 'this_worker' | 'external' | 'drop' | 'none';
type ProviderName = 'cloudflare' | 'resend';

interface HealthDomainRow {
  id: string;
  owner_user_id: string;
  domain_name: string;
  cloudflare_zone_id: string;
  cloudflare_account_id: string | null;
  worker_name: string;
  enabled: number;
  unknown_recipient_policy: 'reject' | 'collect';
  cloudflare_next_check_at: string | null;
  cloudflare_check_token: string | null;
  cloudflare_check_expires_at: string | null;
  cloudflare_failure_count: number;
  last_error_code: string | null;
  last_error_at: string | null;
  resend_next_check_at: string | null;
  resend_check_token: string | null;
  resend_check_expires_at: string | null;
  resend_failure_count: number;
}

interface CloudflareHealthClient {
  getZone(zoneId: string): ReturnType<CloudflareEmailRoutingClient['getZone']>;
  listRules(zoneId: string): ReturnType<CloudflareEmailRoutingClient['listRules']>;
  getCatchAll(zoneId: string): ReturnType<CloudflareEmailRoutingClient['getCatchAll']>;
}

interface ProviderCheckResult {
  errorCode: string | null;
  retryable: boolean;
  observedAt: string | null;
  catchAllTarget?: CatchAllTarget;
  catchAllObservedAt?: string;
  resend?: {
    id: string | null;
    status: 'pending' | 'verified' | 'failed';
    sendingStatus: 'unknown' | 'enabled' | 'disabled';
  };
}

export interface MailHealthRefreshDependencies {
  nowMs?: () => number;
  randomUUID?: () => string;
  maxDomainsPerProvider?: number;
  cloudflareClientFactory?: (token: string, startedAt: number) => CloudflareHealthClient;
  resendLookup?: (apiKey: string, domainName: string, options?: { timeoutMs?: number; deadlineAt?: number }) => Promise<ResendDomainStatus | null>;
}

export interface ProviderRefreshSummary {
  state: 'completed' | 'not_configured' | 'unavailable';
  checked: number;
  skippedBusy: number;
  errorCode: string | null;
}

export interface MailHealthRefreshSummary {
  cloudflare: ProviderRefreshSummary;
  resend: ProviderRefreshSummary;
}

function isoAt(milliseconds: number) {
  return new Date(milliseconds).toISOString();
}

function catchAllTarget(catchAll: CloudflareCatchAll, workerName: string): CatchAllTarget {
  if (!catchAll.enabled) return 'none';
  const action = catchAll.actions[0];
  if (!action) return 'unknown';
  if (action.type === 'drop') return 'drop';
  if (catchAll.actions.length === 1 && action.type === 'worker' && action.value.length === 1 && action.value[0] === workerName) return 'this_worker';
  return 'external';
}

function classifyCloudflareError(error: unknown) {
  if (error instanceof CloudflareEmailRoutingError) {
    const retryable = ['rate_limited', 'timeout', 'network_failure', 'upstream_failed'].includes(error.code);
    return { errorCode: 'cloudflare_' + error.code, retryable };
  }
  return { errorCode: 'cloudflare_check_failed', retryable: true };
}

function classifyResendError(error: unknown) {
  if (error instanceof ResendDomainError) {
    const retryable = ['rate_limited', 'timeout', 'network_failure', 'upstream_failed'].includes(error.code);
    return { errorCode: 'resend_' + error.code, retryable };
  }
  return { errorCode: 'resend_check_failed', retryable: true };
}

function validateZone(domain: HealthDomainRow, zone: { id: string; name: string; accountId: string | null }) {
  let zoneName: string;
  try {
    zoneName = normalizeMailDomain(zone.name);
  } catch {
    return false;
  }
  const domainMatchesZone = domain.domain_name === zoneName || domain.domain_name.endsWith('.' + zoneName);
  const accountMatches = !domain.cloudflare_account_id || !zone.accountId || domain.cloudflare_account_id === zone.accountId;
  return zone.id === domain.cloudflare_zone_id && domainMatchesZone && accountMatches;
}

async function checkManagedRouteDrift(
  env: CloudflareEnv,
  domain: HealthDomainRow,
  rules: CloudflareEmailRoutingRule[]
) {
  const addresses = await env.DB.prepare(
    `SELECT id, email, routing_rule_id FROM mail_addresses
     WHERE owner_user_id = ? AND domain_id = ? AND lifecycle_status <> 'deleted' AND routing_owner = 'flaremail'`
  ).bind(domain.owner_user_id, domain.id).all<{ id: string; email: string; routing_rule_id: string | null }>();

  for (const address of await filterOwnedMailboxes(env, addresses.results ?? [])) {
    const matches = rules.filter((rule) => isExactRecipientRule(rule, address.email));
    if (matches.length !== 1 || !isFlareMailManagedWorkerRule(matches[0]!, {
      addressId: address.id,
      email: address.email,
      workerName: domain.worker_name,
      ruleId: address.routing_rule_id
    })) return true;
  }
  return false;
}

async function checkCloudflareDomain(
  env: CloudflareEnv,
  domain: HealthDomainRow,
  client: CloudflareHealthClient,
  nowMs: number,
  productionWorker?: string
): Promise<ProviderCheckResult> {
  if (productionWorker ? domain.worker_name !== productionWorker : hasWorkerMappingConflict(env, domain.worker_name)) {
    return { errorCode: 'cloudflare_worker_mapping_conflict', retryable: false, observedAt: null, catchAllTarget: 'unknown' };
  }
  const [zoneObservation, catchAllObservation] = await Promise.allSettled([
    client.getZone(domain.cloudflare_zone_id),
    client.getCatchAll(domain.cloudflare_zone_id)
  ]);
  if (zoneObservation.status === 'fulfilled' && !validateZone(domain, zoneObservation.value)) {
    return { errorCode: 'cloudflare_zone_mapping_conflict', retryable: false, observedAt: null, catchAllTarget: 'unknown' };
  }
  if (zoneObservation.status === 'rejected' || catchAllObservation.status === 'rejected') {
    const errors = [zoneObservation, catchAllObservation].flatMap(observation =>
      observation.status === 'rejected' ? [classifyCloudflareError(observation.reason)] : []);
    const target = productionWorker && catchAllObservation.status === 'fulfilled'
      ? catchAllTarget(catchAllObservation.value, productionWorker) : undefined;
    return { ...(errors.find(error => !error.retryable) ?? errors[0]!), observedAt: null, catchAllTarget: target };
  }
  const catchAll = catchAllObservation.value;

  const target = catchAllTarget(catchAll, productionWorker ?? domain.worker_name);
  const catchAllObservedAt = isoAt(nowMs);
  try {
    const routeDrift = !productionWorker && await checkManagedRouteDrift(env, domain, await client.listRules(domain.cloudflare_zone_id));
    const collectOwnershipError = domain.unknown_recipient_policy === 'collect'
      ? await catchAllOwnershipError(env, domain.domain_name) : null;
    const collectMismatch = domain.unknown_recipient_policy === 'collect' && target !== 'this_worker';
    return {
      errorCode: collectOwnershipError ?? (collectMismatch ? 'cloudflare_collect_catch_all_unavailable' : routeDrift ? 'cloudflare_managed_route_needs_review' : null),
      retryable: false,
      observedAt: isoAt(nowMs),
      catchAllTarget: target,
      catchAllObservedAt
    };
  } catch (error) {
    return {
      ...(productionWorker ? { errorCode: 'cloudflare_routing_registry_unavailable', retryable: true } : classifyCloudflareError(error)),
      observedAt: null,
      catchAllTarget: target,
      catchAllObservedAt
    };
  }
}

async function checkResendDomain(
  domain: HealthDomainRow,
  apiKey: string,
  lookup: NonNullable<MailHealthRefreshDependencies['resendLookup']>,
  nowMs: number
): Promise<ProviderCheckResult> {
  try {
    const result = await lookup(apiKey, domain.domain_name, { timeoutMs: 4_000, deadlineAt: nowMs + 10_000 });
    const ready = canSendFromResendDomain(result, domain.domain_name);
    const status = result?.status === 'failed' ? 'failed' : ready ? 'verified' : 'pending';
    const sendingStatus = result?.sendingEnabled === true ? 'enabled' : result?.sendingEnabled === false ? 'disabled' : 'unknown';
    const errorCode = !result ? 'resend_domain_missing' : status === 'failed' ? 'resend_domain_failed' :
      status !== 'verified' ? 'resend_domain_not_verified' : sendingStatus !== 'enabled' ? 'resend_sending_disabled' : null;
    return {
      errorCode,
      retryable: false,
      observedAt: isoAt(nowMs),
      resend: { id: result?.id ?? null, status, sendingStatus }
    };
  } catch (error) {
    return { ...classifyResendError(error), observedAt: null };
  }
}

function nextProviderCheckDue(provider: ProviderName, observesPreviewCatchAll: boolean) {
  const firstProductionCheck = observesPreviewCatchAll
    ? ` OR (COALESCE(last_error_code, '') <> '${PREVIEW_CATCH_ALL_CRON_VERIFIED}'
        AND INSTR(COALESCE(last_error_code, ''), '${PREVIEW_CATCH_ALL_ERROR_PREFIX}') <> 1)`
    : '';
  return `(${provider}_next_check_at IS NULL OR ${provider}_next_check_at <= ?${firstProductionCheck})`;
}

function selectCandidates(db: D1Database, provider: ProviderName, now: string, catchAllDomains?: string[]) {
  const stem = provider === 'cloudflare' ? 'cloudflare' : 'resend';
  return db.prepare(
    `SELECT id, owner_user_id, domain_name, cloudflare_zone_id, cloudflare_account_id, worker_name,
            enabled, unknown_recipient_policy, cloudflare_next_check_at, cloudflare_check_token, cloudflare_check_expires_at,
            cloudflare_failure_count, last_error_code, last_error_at, resend_next_check_at, resend_check_token, resend_check_expires_at,
            resend_failure_count
     FROM mail_domains
     WHERE ${nextProviderCheckDue(provider, Boolean(catchAllDomains))}
       AND (${stem}_check_token IS NULL OR ${stem}_check_expires_at IS NULL OR ${stem}_check_expires_at <= ?)
       ${catchAllDomains ? "AND enabled = 1 AND unknown_recipient_policy = 'collect' AND lower(domain_name) IN (SELECT value FROM json_each(?))" : ''}
     ORDER BY CASE WHEN ${stem}_next_check_at IS NULL THEN 0 ELSE 1 END, ${stem}_next_check_at, domain_name COLLATE NOCASE, id
     LIMIT ?`
  ).bind(now, now, ...(catchAllDomains ? [JSON.stringify(catchAllDomains)] : []), candidateReadLimit).all<HealthDomainRow>();
}

async function claimDomain(
  db: D1Database, provider: ProviderName, domain: HealthDomainRow, token: string, startedAt: string,
  foreground: boolean, observesPreviewCatchAll: boolean
) {
  const expiresAt = isoAt(Date.parse(startedAt) + providerLeaseMs);
  const stem = provider;
  // The D1 write count also includes schema 51's send-clock trigger. Only
  // the directly updated row proves that this invocation acquired the lease.
  const claimed = await db.prepare(
    `UPDATE mail_domains SET ${stem}_check_token = ?, ${stem}_check_expires_at = ?, updated_at = ?
     WHERE id = ? AND owner_user_id = ?
       ${provider === 'cloudflare' ? 'AND enabled = ? AND unknown_recipient_policy = ?' : ''}
       AND ${foreground
         ? `(${stem}_checked_at IS NULL OR ${stem}_checked_at <= ?) AND (${stem}_error_at IS NULL OR ${stem}_error_at <= ?)`
         : nextProviderCheckDue(provider, observesPreviewCatchAll)}
       AND (${stem}_check_token IS NULL OR ${stem}_check_expires_at IS NULL OR ${stem}_check_expires_at <= ?)
     RETURNING id`
  ).bind(token, expiresAt, startedAt, domain.id, domain.owner_user_id,
    ...(provider === 'cloudflare' ? [domain.enabled, domain.unknown_recipient_policy] : []),
    ...(foreground ? [isoAt(Date.parse(startedAt) - 5 * 60 * 1000), isoAt(Date.parse(startedAt) - 5 * 60 * 1000)] : [startedAt]),
    startedAt).first<{ id: string }>();
  return claimed?.id === domain.id;
}

async function saveCloudflareResult(
  db: D1Database,
  domain: HealthDomainRow,
  token: string,
  result: ProviderCheckResult,
  nowMs: number,
  catchAllOnly = false,
  preserveCatchAllObservation = false
) {
  const previousCatchAllError = catchAllOnly ? previewCatchAllError(domain.last_error_code, domain.last_error_at) : null;
  const previousFailures = catchAllOnly ? previousCatchAllError?.retryCount ?? 0 : Number(domain.cloudflare_failure_count ?? 0);
  const failureCount = result.errorCode && result.retryable ? Math.min(previousFailures + 1, 1000) : 0;
  const nextAt = mailHealthNextCheckAt(domain.id, nowMs, Math.max(1, failureCount), result.errorCode, result.retryable);
  if (catchAllOnly) {
    const retry = failureCount ? String(failureCount) + ':' : '';
    const verifiedAt = !result.errorCode && result.catchAllTarget === 'this_worker' ? result.catchAllObservedAt : null;
    const observationCode = verifiedAt ? PREVIEW_CATCH_ALL_CRON_VERIFIED
      : result.errorCode ? PREVIEW_CATCH_ALL_ERROR_PREFIX + retry + result.errorCode : null;
    const hadProductionObservation = domain.last_error_code === PREVIEW_CATCH_ALL_CRON_VERIFIED || Boolean(previousCatchAllError);
    const keepVerification = hadProductionObservation && TRANSIENT_CLOUDFLARE_HEALTH_ERRORS.has(result.errorCode ?? '') &&
      (result.catchAllTarget === undefined || result.catchAllTarget === 'this_worker');
    // The legacy mirror holds the narrower observation; full mailbox diagnostics use the Cloudflare columns.
    await db.prepare(`UPDATE mail_domains SET
        catch_all_target = COALESCE(?, catch_all_target),
        catch_all_checked_at = CASE WHEN ? THEN catch_all_checked_at ELSE ? END,
        last_error_code = COALESCE(?, cloudflare_error_code),
        last_error_at = CASE WHEN ? IS NULL THEN cloudflare_error_at ELSE ? END,
        cloudflare_next_check_at = ?, cloudflare_check_token = NULL, cloudflare_check_expires_at = NULL, updated_at = ?
      WHERE id = ? AND owner_user_id = ? AND cloudflare_check_token = ?`)
      .bind(result.catchAllTarget ?? null, keepVerification ? 1 : 0, verifiedAt ?? null,
        observationCode, observationCode, verifiedAt ?? isoAt(nowMs), nextAt, isoAt(nowMs), domain.id, domain.owner_user_id, token).run();
    return;
  }
  await db.prepare(
    `UPDATE mail_domains SET
       catch_all_target = COALESCE(?, catch_all_target),
       catch_all_checked_at = COALESCE(?, catch_all_checked_at),
       cloudflare_checked_at = COALESCE(?, cloudflare_checked_at),
       cloudflare_error_code = ?, cloudflare_error_at = ?, cloudflare_failure_count = ?,
       ${preserveCatchAllObservation ? '' : 'cloudflare_next_check_at = ?, last_error_code = ?, last_error_at = ?,'}
       cloudflare_check_token = NULL, cloudflare_check_expires_at = NULL, updated_at = ?
     WHERE id = ? AND owner_user_id = ? AND cloudflare_check_token = ?`
  ).bind(
    preserveCatchAllObservation ? null : result.catchAllTarget ?? null,
    preserveCatchAllObservation ? null : result.catchAllObservedAt ?? null,
    result.observedAt,
    result.errorCode, result.errorCode ? isoAt(nowMs) : null, failureCount,
    ...(preserveCatchAllObservation ? [] : [nextAt, result.errorCode, result.errorCode ? isoAt(nowMs) : null]), isoAt(nowMs),
    domain.id, domain.owner_user_id, token
  ).run();
}

async function saveResendResult(
  db: D1Database,
  domain: HealthDomainRow,
  token: string,
  result: ProviderCheckResult,
  nowMs: number
) {
  const previousFailures = Number(domain.resend_failure_count ?? 0);
  const failureCount = result.errorCode && result.retryable ? Math.min(previousFailures + 1, 1000) : 0;
  const nextAt = mailHealthNextCheckAt(domain.id, nowMs, Math.max(1, failureCount), result.errorCode, result.retryable);
  const observed = result.resend;
  await db.prepare(
    `UPDATE mail_domains SET
       resend_domain_id = CASE WHEN ? = 1 THEN ? ELSE resend_domain_id END,
       resend_status = CASE WHEN ? = 1 THEN ? ELSE resend_status END,
       resend_sending_status = CASE WHEN ? = 1 THEN ? ELSE resend_sending_status END,
       resend_checked_at = CASE WHEN ? IS NULL THEN resend_checked_at ELSE ? END,
       resend_error_code = ?, resend_error_at = ?, resend_failure_count = ?, resend_next_check_at = ?,
       resend_check_token = NULL, resend_check_expires_at = NULL, updated_at = ?
     WHERE id = ? AND owner_user_id = ? AND resend_check_token = ?`
  ).bind(
    observed ? 1 : 0, observed?.id ?? null,
    observed ? 1 : 0, observed?.status ?? null,
    observed ? 1 : 0, observed?.sendingStatus ?? null,
    result.observedAt, result.observedAt,
    result.errorCode, result.errorCode ? isoAt(nowMs) : null, failureCount, nextAt, isoAt(nowMs),
    domain.id, domain.owner_user_id, token
  ).run();
}

async function runProvider(
  env: CloudflareEnv,
  provider: ProviderName,
  credential: string | undefined,
  dependencies: MailHealthRefreshDependencies,
  foregroundDomain?: HealthDomainRow,
  catchAll?: { domains: string[]; workerName: string }
): Promise<ProviderRefreshSummary> {
  if (!credential?.trim()) return { state: 'not_configured', checked: 0, skippedBusy: 0, errorCode: null };
  if (!env.DB) return { state: 'unavailable', checked: 0, skippedBusy: 0, errorCode: 'd1_unavailable' };
  const nowMs = dependencies.nowMs ?? Date.now;
  const uuid = dependencies.randomUUID ?? (() => crypto.randomUUID());
  const startedAt = isoAt(nowMs());
  const selected = foregroundDomain ? { results: [foregroundDomain] } : await selectCandidates(env.DB, provider, startedAt, catchAll?.domains);
  const limit = Math.max(1, Math.min(5, dependencies.maxDomainsPerProvider ?? maxDomainsPerProvider));
  let checked = 0;
  let skippedBusy = 0;

  for (const domain of selected.results ?? []) {
    if (checked >= limit) break;
    const token = uuid();
    if (!await claimDomain(env.DB, provider, domain, token, startedAt, Boolean(foregroundDomain), Boolean(catchAll))) {
      skippedBusy += 1;
      continue;
    }
    const currentTime = nowMs();
    let result: ProviderCheckResult;
    if (provider === 'cloudflare') {
      const apiToken = credential.trim();
      const client = dependencies.cloudflareClientFactory?.(apiToken, currentTime) ??
        new CloudflareEmailRoutingClient({
          token: apiToken,
          timeoutMs: 4_000,
          maxRulePages: 10,
          deadlineAt: currentTime + 12_000
        });
      result = await checkCloudflareDomain(env, domain, client, nowMs(), catchAll?.workerName);
      await saveCloudflareResult(env.DB, domain, token, result, nowMs(), Boolean(catchAll),
        hasProductionCatchAllObserver(env, domain));
    } else {
      result = await checkResendDomain(
        domain,
        credential.trim(),
        dependencies.resendLookup ?? getExactResendDomain,
        currentTime
      );
      await saveResendResult(env.DB, domain, token, result, nowMs());
    }
    checked += 1;
  }

  return { state: 'completed', checked, skippedBusy, errorCode: null };
}

/**
 * Refreshes at most one due domain per provider per scheduled invocation. The
 * Cloudflare and Resend leases, timestamps, errors, and backoff are independent.
 * Every provider call here is read-only; address lifecycle and intent columns
 * are deliberately not changed by scheduled observations.
 */
export async function refreshMailDomainHealth(
  env: CloudflareEnv,
  dependencies: MailHealthRefreshDependencies = {}
): Promise<MailHealthRefreshSummary> {
  return refreshProviders(env, dependencies);
}

/** Production observes PRE-owned catch-alls through its existing read operations. */
export async function refreshPreviewCatchAllHealth(env: CloudflareEnv, dependencies: MailHealthRefreshDependencies = {}) {
  const routing = readInboundRouting(env);
  const workerName = env.INBOUND_ROUTING_SCOPE?.workerName;
  if (routing?.environment !== 'production' || !workerName || !env.PRE_INBOUND_SETTINGS || !env.PRE_INBOUND_DB) return;
  const { results } = await routing.db.prepare(`SELECT route_key FROM inbound_routing_ownership
    WHERE kind = 'catch_all' AND environment = 'preview'`).all<{ route_key: string }>();
  if (!results.length) return;
  const preview = { ...env, DB: env.PRE_INBOUND_DB, INBOUND_ROUTING_SCOPE: { environment: 'preview' as const } };
  const token = emailRoutingToken(env);
  return runProvider(preview, 'cloudflare', token, dependencies, undefined, { domains: results.map(row => row.route_key), workerName });
}

/** Foreground observations share Cron's locks but never reconcile address lifecycle. */
export async function refreshManagedMailDomainHealth(
  env: CloudflareEnv, ownerUserId: string, domainId: string,
  dependencies: MailHealthRefreshDependencies = {}
): Promise<MailHealthRefreshSummary> {
  if (!env.DB) throw new ApiError(503, 'D1_UNAVAILABLE', '工作区数据服务暂不可用。');
  const domain = await env.DB.prepare('SELECT * FROM mail_domains WHERE id = ? AND owner_user_id = ?')
    .bind(domainId, ownerUserId).first<HealthDomainRow>();
  if (!domain) throw new ApiError(404, 'MAIL_DOMAIN_NOT_FOUND', '邮件域名不存在。', undefined, undefined, false);
  return refreshProviders(env, dependencies, domain);
}

async function refreshProviders(
  env: CloudflareEnv, dependencies: MailHealthRefreshDependencies, foregroundDomain?: HealthDomainRow
): Promise<MailHealthRefreshSummary> {
  const [cloudflare, resend] = await Promise.allSettled([
    runProvider(
      env,
      'cloudflare',
      emailRoutingToken(env),
      dependencies,
      foregroundDomain
    ),
    runProvider(env, 'resend', env.RESEND_API_KEY?.trim(), dependencies, foregroundDomain)
  ]);
  return {
    cloudflare: cloudflare.status === 'fulfilled'
      ? cloudflare.value
      : { state: 'unavailable', checked: 0, skippedBusy: 0, errorCode: 'cloudflare_scheduler_failed' },
    resend: resend.status === 'fulfilled'
      ? resend.value
      : { state: 'unavailable', checked: 0, skippedBusy: 0, errorCode: 'resend_scheduler_failed' }
  };
}
