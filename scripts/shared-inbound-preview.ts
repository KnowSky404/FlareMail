import { cloudflareRoutingMode, cloudflareRuntimeSecret, usesSharedRoutingCredential } from '../src/lib/domain/cloudflare-credentials.ts';
import { accessSync, constants, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { delimiter, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { CloudflareTarget } from './cloudflare-target.ts';
import { normalizePreInboundRecipient } from '../src/lib/server/inbound/pre-inbound.ts';
import { isMailHealthFresh, MAIL_HEALTH_REFRESH_WINDOW_MS, PREVIEW_CATCH_ALL_CRON_VERIFIED } from '../src/lib/domain/mail/health.ts';
import { identityClaimsSql, ownershipClaimsSql, planIdentityClaims } from './inbound-routing-inventory.ts';

export const nativePreviewName = 'mail';

export function sharedInboundPreviewTargetHash(target: CloudflareTarget) {
  return createHash('sha256').update(JSON.stringify(target)).digest('hex');
}

export function fixedReservationHash(value: string | undefined) {
  return value === undefined ? null : createHash('sha256').update(normalizePreInboundRecipient(value)).digest('hex');
}

function routingD1Id(value: unknown) {
  return typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(value) ? value.toLowerCase() : null;
}

function readRecentReceipt(receiptPath: string, errorCode: string) {
  const file = statSync(receiptPath);
  if (!file.isFile() || (file.mode & 0o077) !== 0) throw new Error(errorCode);
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  if (!receipt || typeof receipt !== 'object') throw new Error(errorCode);
  const age = Date.now() - Date.parse(receipt.checkedAt);
  if (receipt.accountId !== process.env.CLOUDFLARE_ACCOUNT_ID || !/^[a-f0-9]{32}$/u.test(receipt.accountId) ||
      !(age >= 0 && age < 10 * 60_000)) throw new Error(errorCode);
  return receipt;
}

export function assertSharedInboundPreview(target: CloudflareTarget, receiptPath: string) {
  const receipt = readRecentReceipt(receiptPath, 'INBOUND_PREVIEW_PREFLIGHT_INVALID');
  const previewDb = routingD1Id(target.databaseId);
  const productionDb = routingD1Id(receipt.production?.databaseId);
  const registry = routingD1Id(target.inboundRouting?.databaseId);
  const delivery = receipt.production?.previewDelivery;
  const legacyFixedDelivery = delivery?.routingDatabaseId === null;
  const reserved = fixedReservationHash(target.vars.PRE_INBOUND_RECIPIENT);
  const managementEnabled = receipt.previewManagementAuthorized === true;
  const previewDeploymentId = receipt.preview?.deploymentId;
  const recovering = previewDeploymentId === null;
  if (receipt.previewName !== nativePreviewName || receipt.workerName !== target.name ||
      !receipt.production?.deploymentId ||
      (recovering ? managementEnabled || !delivery || legacyFixedDelivery
        : typeof previewDeploymentId !== 'string' || !previewDeploymentId) ||
      !/^[a-f0-9]{40}$/u.test(receipt.previewCommit) || target.vars.APP_VERSION !== 'preview+' + receipt.previewCommit.slice(0, 7) ||
      receipt.targetHash !== sharedInboundPreviewTargetHash(target) ||
      !previewDb || !productionDb || !registry || new Set([previewDb, productionDb, registry]).size !== 3 ||
      routingD1Id(receipt.preview.databaseId) !== previewDb || routingD1Id(receipt.routingDatabaseId) !== registry ||
      receipt.preview.bucket !== target.bucket || !receipt.production.bucket || receipt.production.bucket === target.bucket ||
      (receipt.fixedReservationHash ?? null) !== reserved ||
      (delivery !== null && (routingD1Id(delivery?.databaseId) !== previewDb || delivery?.bucket !== target.bucket ||
        (legacyFixedDelivery ? !reserved : routingD1Id(delivery?.routingDatabaseId) !== registry) ||
        (delivery?.fixedReservationHash ?? null) !== reserved)) ||
      receipt.registryVerified !== true || receipt.previewBaseVerified !== true || target.cron.length !== 0 ||
      ['AUTO_REPLY_ENABLED', 'INBOUND_NOTIFICATION_ENABLED', 'TELEGRAM_ENABLED'].some(key => target.vars[key] !== 'false') ||
      Object.hasOwn(target.vars, 'CLOUDFLARE_EMAIL_ROUTING_TOKEN') ||
      (!managementEnabled && (target.secrets?.includes('CLOUDFLARE_EMAIL_ROUTING_TOKEN') ||
        usesSharedRoutingCredential(target.vars[cloudflareRoutingMode]))) ||
      (managementEnabled && (delivery === null || legacyFixedDelivery || target.vars.MAIL_IDENTITY_WORKER_NAME !== target.name ||
        (target.secrets?.includes(cloudflareRuntimeSecret)
          ? target.vars.CLOUDFLARE_ACCOUNT_ID !== receipt.accountId || target.vars[cloudflareRoutingMode] !== 'manage'
          : target.vars.MAIL_IDENTITY_ACCOUNT_ID !== receipt.accountId)))) {
    throw new Error('INBOUND_PREVIEW_PREFLIGHT_INVALID');
  }
  return {
    previewCommit: receipt.previewCommit as string, deploymentId: receipt.production.deploymentId as string,
    productionDb, productionBucket: receipt.production.bucket as string, expectsDelivery: delivery !== null, legacyFixedDelivery, managementEnabled,
    previewDeploymentId: previewDeploymentId as string | null
  };
}

export function assertSharedInboundProduction(target: CloudflareTarget, receiptPath: string) {
  const errorCode = 'INBOUND_PRODUCTION_PREFLIGHT_INVALID';
  const receipt = readRecentReceipt(receiptPath, errorCode);
  const productionDb = routingD1Id(target.databaseId);
  const previewDb = routingD1Id(target.preInbound?.databaseId);
  const registry = routingD1Id(target.inboundRouting?.databaseId);
  const phase = receipt.phase;
  const pauseOnly = phase === 'pause';
  const resuming = phase === 'resume';
  const reserved = fixedReservationHash(target.vars.PRE_INBOUND_RECIPIENT);
  if (!['protect', 'activate', 'maintain', 'pause', 'resume'].includes(phase) || (target.vars.PRE_INBOUND_ENABLED === 'false') !== (phase === 'protect' || pauseOnly) ||
      receipt.workerName !== target.name || receipt.previewName !== nativePreviewName ||
      receipt.targetHash !== sharedInboundPreviewTargetHash(target) ||
      !/^[a-f0-9]{40}$/u.test(receipt.releaseCommit) ||
      target.vars.APP_VERSION !== 'production+' + receipt.releaseCommit.slice(0, 7) ||
      (!pauseOnly && (!/^[a-f0-9]{40}$/u.test(receipt.acceptedPreviewCommit) ||
        receipt.preview?.buildLabel !== 'preview+' + receipt.acceptedPreviewCommit.slice(0, 7) ||
        (receipt.ownerAcceptanceVerified !== true && receipt.ownerDelegatedAcceptance !== true) ||
        !receipt.preview?.deploymentId || routingD1Id(receipt.preview.databaseId) !== previewDb || receipt.preview.bucket !== target.preInbound?.bucket ||
        (receipt.preview.fixedReservationHash ?? null) !== reserved)) || !receipt.production?.deploymentId ||
      !productionDb || !previewDb || !registry || new Set([productionDb, previewDb, registry]).size !== 3 ||
      routingD1Id(receipt.production.databaseId) !== productionDb ||
      routingD1Id(receipt.routingDatabaseId) !== registry || receipt.production.bucket !== target.bucket ||
      target.preInbound?.bucket === target.bucket ||
      (receipt.production.fixedReservationHash && receipt.production.fixedReservationHash !== reserved) ||
      (phase === 'protect' && (receipt.production.fixedReservationHash !== reserved ||
        (!reserved && receipt.legacyFixedRecipientAbsent !== true))) ||
      receipt.registryVerified !== true || receipt.versionUrlsDisabled !== true || (!pauseOnly && !target.cron.length) ||
      (!pauseOnly && !resuming && phase !== 'maintain' && receipt.legacyOperationsQuiesced !== true) ||
      (phase === 'activate' && (!routingD1Id(receipt.protectVersionId) || receipt.protectionActive !== true ||
        receipt.mailRoutesAndMappingsVerified !== true || receipt.preCatchAllsVerified !== true))) {
    throw new Error(errorCode);
  }
  return {
    releaseCommit: receipt.releaseCommit as string, acceptedPreviewCommit: receipt.acceptedPreviewCommit as string,
    deploymentId: receipt.production.deploymentId as string, protectVersionId: phase === 'activate' ? receipt.protectVersionId as string : null,
    protecting: phase === 'protect', maintaining: phase === 'maintain', pauseOnly, resuming,
    previewDeploymentId: (receipt.preview?.deploymentId ?? '') as string, previewBuildLabel: (receipt.preview?.buildLabel ?? '') as string
  };
}

function git(projectRoot: string, args: string[]) {
  return execFileSync('git', args, { cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function assertReleaseCheckout(projectRoot: string, commit: string, code: string) {
  if (git(projectRoot, ['rev-parse', 'HEAD']) !== commit || git(projectRoot, ['status', '--porcelain'])) {
    throw new Error(code);
  }
}

export function assertProductionReleaseSource(projectRoot: string, source: { releaseCommit: string; acceptedPreviewCommit: string }) {
  assertReleaseCheckout(projectRoot, source.releaseCommit, 'INBOUND_PRODUCTION_RELEASE_SOURCE_NOT_VERIFIED');
  try {
    if (git(projectRoot, ['rev-parse', source.releaseCommit + '^{tree}']) === git(projectRoot, ['rev-parse', source.acceptedPreviewCommit + '^{tree}'])) return;
  } catch {
    // A missing accepted source revision is also insufficient release evidence.
  }
  throw new Error('INBOUND_PRODUCTION_RELEASE_DIFFERS_FROM_PRE_ACCEPTANCE');
}

interface WorkerBindingMetadata {
  name: string;
  type?: string;
  database_id?: string;
  id?: string;
  bucket_name?: string;
  namespace_id?: string;
  text?: string;
  json?: { recipient?: string | null; enabled?: boolean; readOnly?: boolean; environment?: string; workerName?: string; previewCatchAllCapacity?: number } | string;
}

function readRoutingScope(value: WorkerBindingMetadata['json']) {
  try {
    return typeof value === 'string' ? JSON.parse(value) as Exclude<WorkerBindingMetadata['json'], string> : value;
  } catch {
    return null;
  }
}

function readActiveProduction(worker: string) {
  if (!/^[a-f0-9]{32}$/u.test(process.env.CLOUDFLARE_ACCOUNT_ID ?? '')) {
    throw new Error('INBOUND_PRODUCTION_ACCOUNT_NOT_VERIFIED');
  }
  // Avoid evaluating the project's Cloudflare configuration during metadata reads.
  const directory = mkdtempSync(join(tmpdir(), 'flaremail-active-worker-'));
  const cf = (args: string[]) => JSON.parse(execFileSync('cf', args, {
    cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 12_000
  }));
  try {
    let deployments;
    try {
      deployments = cf(['workers', 'deployments', 'list', '--worker', worker, '--per-page', '1']).deployments;
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr ?? '';
      if (/\[10007\].*worker does not exist/iu.test(stderr) && /\b404 Not Found\b/u.test(stderr)) return null;
      throw new Error('INBOUND_PRODUCTION_ACTIVE_BINDINGS_UNAVAILABLE');
    }
    if (!Array.isArray(deployments)) throw new Error('INBOUND_PRODUCTION_ACTIVE_BINDINGS_UNAVAILABLE');
    if (!deployments.length) return null;
    const versions = deployments[0].versions;
    const activeVersions = Array.isArray(versions) ? versions.filter(item => item.percentage > 0) : [];
    if (!activeVersions.length || activeVersions.some(item => !routingD1Id(item.version_id))) {
      throw new Error('INBOUND_PRODUCTION_ACTIVE_BINDINGS_UNAVAILABLE');
    }
    const metadata = activeVersions.map(version => {
      let details;
      try {
        details = cf(['workers', 'versions', 'get', version.version_id, '--worker', worker]);
      } catch {
        throw new Error('INBOUND_PRODUCTION_ACTIVE_BINDINGS_UNAVAILABLE');
      }
      const bindings = details.bindings ?? details.resources?.bindings;
      const runtime = details.resources?.script_runtime ?? details;
      if (!Array.isArray(bindings)) throw new Error('INBOUND_PRODUCTION_ACTIVE_BINDINGS_UNAVAILABLE');
      return {
        id: String(version.version_id), percentage: Number(version.percentage), bindings: bindings as WorkerBindingMetadata[],
        deployedAt: Date.parse(deployments[0].created_on ?? ''),
        compatibilityDate: runtime.compatibility_date as string | undefined,
        compatibilityFlags: (runtime.compatibility_flags ?? []) as string[]
      };
    });
    return { deploymentId: String(deployments[0].id), versions: metadata };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function assertPreviewOAuthIsolation(targetId: string | undefined, existing: { id?: string; namespace_id?: string } | undefined) {
  if (!targetId || !existing) return;
  const activeId = existing.namespace_id ?? existing.id;
  if (!activeId || !/^[a-f0-9]{32}$/iu.test(activeId) || activeId.toLowerCase() === targetId) {
    throw new Error('PREVIEW_OAUTH_KV_NOT_ISOLATED');
  }
}

export function assertLegacyProductionHasNoActiveInboundProtection(worker: string, previewOAuthKvId?: string) {
  const active = readActiveProduction(worker);
  for (const version of active?.versions ?? []) {
    assertPreviewOAuthIsolation(previewOAuthKvId, version.bindings.find(binding => binding.name === 'OAUTH_KV'));
  }
  if (active?.versions.some(version => version.bindings.some(binding =>
    ['INBOUND_ROUTING_DB', 'INBOUND_ROUTING_SCOPE', 'PRE_INBOUND_SETTINGS'].includes(binding.name)))) {
    throw new Error('INBOUND_PRODUCTION_ACTIVE_PROTECTION_REQUIRED');
  }
}

function requireActiveProductionVersion(workerName: string, deploymentId: string) {
  const active = readActiveProduction(workerName);
  const version = active?.versions?.[0];
  if (!version || active?.deploymentId !== deploymentId || active.versions.length !== 1 || version.percentage !== 100) {
    throw new Error('INBOUND_PRODUCTION_DEPLOYMENT_CHANGED');
  }
  const binding = (name: string) => version.bindings.find(entry => entry.name === name);
  const db = (name: string) => routingD1Id(binding(name)?.database_id ?? binding(name)?.id);
  const bucket = (name: string) => binding(name)?.bucket_name;
  const value = binding('PRE_INBOUND_SETTINGS')?.json;
  const settings = typeof value === 'string' ? JSON.parse(value) as Exclude<WorkerBindingMetadata['json'], string> : value;
  return { version, binding, db, bucket, settings };
}

function cloudflareReleaseIdentity(projectRoot: string) {
  return JSON.parse(execFileSync('cf', ['auth', 'whoami', '--json'], {
    cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 12_000
  })) as { authenticated?: boolean; accounts?: { id?: string }[]; profile?: { name?: string } };
}

export function pinCloudflareReleaseIdentity(projectRoot: string, discoverAccount: boolean) {
  if (process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_AUTH_PROFILE) return;
  const auth = cloudflareReleaseIdentity(projectRoot);
  if (!auth.authenticated) throw new Error('INBOUND_PRODUCTION_ACCOUNT_NOT_VERIFIED');
  const profile = auth.profile?.name;
  if (!process.env.CLOUDFLARE_AUTH_PROFILE && profile && /^[\w-]+$/u.test(profile)) process.env.CLOUDFLARE_AUTH_PROFILE = profile;
  if (discoverAccount && !process.env.CLOUDFLARE_ACCOUNT_ID) {
    let selected: string | undefined;
    try {
      selected = runCloudflareCliModule(projectRoot, 'context',
        "process.stdout.write(await command.a() || '');").trim();
    } catch {
      // Fall back only when cf reports a single accessible account.
    }
    const account = selected || (auth.accounts?.length === 1 ? auth.accounts[0]?.id : undefined);
    if (!account || !/^[a-f0-9]{32}$/u.test(account)) throw new Error('INBOUND_PRODUCTION_ACCOUNT_NOT_VERIFIED');
    process.env.CLOUDFLARE_ACCOUNT_ID = account;
  }
}

const cfMetadataModules = {
  '1.0.0-rc.1': { context: 'context-BiFPu-hE.mjs', raw: 'raw-fetch-g83RSAGp.mjs', auth: 'oauth-DOqdE0PG.mjs', profile: 'm' },
  '1.0.0-rc.6': { context: 'context-9knj92hc.mjs', raw: 'raw-fetch-DH9-qubV.mjs', auth: 'oauth-BKBS8qd5.mjs', profile: 'h' }
} as const;

function cloudflareCliModule(name: 'context' | 'raw') {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    const cli = join(dir, 'cf');
    try {
      accessSync(cli, constants.X_OK);
      if (!statSync(cli).isFile()) continue;
    } catch {
      continue;
    }
    try {
      const root = dirname(dirname(realpathSync(cli)));
      const { name: packageName, version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
      if (packageName === 'cf' && Object.hasOwn(cfMetadataModules, version)) {
        // shortcut: use the pinned CLI's modules until account selection and generic reads have public commands.
        const modules = cfMetadataModules[version as keyof typeof cfMetadataModules];
        return { scriptPath: join(root, 'dist', modules[name]), authModule: modules.auth, profileExport: modules.profile };
      }
    } catch {
      // An unrecognized executable cannot provide the pinned metadata transport.
    }
    break;
  }
  throw new Error('INBOUND_PRODUCTION_PREVIEW_METADATA_AUTH_UNAVAILABLE');
}

function runCloudflareCliModule(projectRoot: string, name: 'context' | 'raw', operation: string, args: string[] = []) {
  const { scriptPath, authModule, profileExport } = cloudflareCliModule(name);
  return execFileSync('node', ['--input-type=module', '-e', `
    import { pathToFileURL } from 'node:url';
    const script = pathToFileURL(process.argv[1]);
    const selectProfile = (await import(new URL(${JSON.stringify(authModule)}, script)))[${JSON.stringify(profileExport)}];
    ${profileExport === 'm' ? 'selectProfile();' : 'selectProfile(process.env.CLOUDFLARE_AUTH_PROFILE);'}
    const command = await import(script);
    ${operation}
  `, scriptPath, ...args], { cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 12_000 });
}

export const cloudflareMetadataTransport = {
  async read(projectRoot: string, resource: string) {
    return runCloudflareCliModule(projectRoot, 'raw', `
      try {
        process.stdout.write(await command.t(process.argv[2]));
      } catch (error) {
        if (error.statusCode !== 404 || !Array.isArray(error.body?.errors) ||
            !error.body.errors.some(item => item.code === 10007)) throw error;
        process.stdout.write(JSON.stringify({ success: false, workerMissing: true }));
      }
    `, [resource]);
  }
};

function cloudflareWorkerMetadata(projectRoot: string, errorCode: string) {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!account || !/^[a-f0-9]{32}$/u.test(account)) throw new Error('INBOUND_PRODUCTION_ACCOUNT_NOT_VERIFIED');
  const token = process.env.CLOUDFLARE_API_TOKEN?.trim() || process.env.CF_API_TOKEN?.trim();
  if (!token) pinCloudflareReleaseIdentity(projectRoot, false);
  async function read<T>(path: string) {
    const resource = '/accounts/' + account + '/workers/' + path;
    try {
      const output = await cloudflareMetadataTransport.read(projectRoot, resource);
      return JSON.parse(output) as {
        success: boolean;
        result: T;
        workerMissing?: boolean;
        result_info?: { page: number; per_page: number; count: number; total_count: number };
      };
    } catch {
      // The transport can include sensitive provider metadata in errors.
      throw new Error(errorCode);
    }
  }
  return {
    async get<T>(path: string, missingWorkerResult?: T) {
      const envelope = await read<T>(path);
      if (envelope.success === true) return envelope.result;
      if (missingWorkerResult !== undefined && envelope.workerMissing === true) return missingWorkerResult;
      throw new Error(errorCode);
    },
    async list<T extends { id?: string }>(path: string) {
      const entries = new Map<string, T>();
      const pageSize = 10;
      let total = 0;
      for (let page = 1; page === 1 || entries.size < total; page++) {
        const { success, result, result_info: info } = await read<T[]>(path + `?page=${page}&per_page=${pageSize}`);
        if (!success || !info || info.page !== page || info.per_page !== pageSize ||
            !Number.isSafeInteger(info.total_count) || info.total_count < 0 ||
            (page > 1 && info.total_count !== total) || !Array.isArray(result) ||
            info.count !== result.length || result.length !== Math.min(pageSize, info.total_count - entries.size)) {
          throw new Error(errorCode);
        }
        total = info.total_count;
        for (const entry of result) {
          if (typeof entry?.id !== 'string' || !entry.id || entries.has(entry.id)) throw new Error(errorCode);
          entries.set(entry.id, entry);
        }
      }
      return [...entries.values()];
    }
  };
}


async function readLiveNativePreview(workerName: string, projectRoot: string, allowMissingWorker = false) {
  const { get, list } = cloudflareWorkerMetadata(projectRoot, 'INBOUND_PRODUCTION_PREVIEW_METADATA_UNAVAILABLE');
  const workers = 'workers/';
  const worker = await get<{ id?: string; previews_base_config?: { env?: Record<string, unknown> } } | null>(
    workers + encodeURIComponent(workerName), allowMissingWorker ? null : undefined
  );
  if (worker === null && allowMissingWorker) return { latest: null, baseEnv: undefined, path: undefined };
  if (!worker?.id) throw new Error('INBOUND_PRODUCTION_PREVIEW_DEPLOYMENT_CHANGED');
  const path = workers + encodeURIComponent(worker.id) + '/previews';
  // The Preview collection can return other slugs even when filtered by slug.
  const previews = await list<{ id: string; slug?: string }>(path);
  const matches = previews.filter(entry => entry.slug === nativePreviewName);
  if (previews.some(entry => typeof entry.slug !== 'string' || !entry.slug) || matches.length > 1) {
    throw new Error('INBOUND_PRODUCTION_PREVIEW_METADATA_UNAVAILABLE');
  }
  const baseEnv = worker.previews_base_config?.env;
  if (!matches.length) return { latest: null, baseEnv, path };
  const [preview] = matches;
  const latest = await get<{ id?: string; env?: Record<string, Omit<WorkerBindingMetadata, 'name'>> }>(
    path + '/' + encodeURIComponent(preview.id) + '/deployments/latest?include=bindings'
  );
  if (!latest?.id || !latest.env || typeof latest.env !== 'object' || Array.isArray(latest.env)) {
    throw new Error('INBOUND_PRODUCTION_PREVIEW_METADATA_UNAVAILABLE');
  }
  return { latest, baseEnv, path };
}

async function assertPreviewHistoryOAuthIsolation(targetId: string | undefined, path: string | undefined, projectRoot: string) {
  if (!targetId || !path) return;
  const errorCode = 'INBOUND_PRODUCTION_PREVIEW_METADATA_UNAVAILABLE';
  const { list } = cloudflareWorkerMetadata(projectRoot, errorCode);
  const previews = await list<{ id?: string }>(path);
  for (const preview of previews) {
    const deployments = await list<{ id?: string; env?: Record<string, Omit<WorkerBindingMetadata, 'name'>> }>(
      path + '/' + encodeURIComponent(preview.id!) + '/deployments'
    );
    for (const deployment of deployments) {
      const env = deployment.env;
      if (!env || typeof env !== 'object' || Array.isArray(env)) throw new Error(errorCode);
      assertPreviewOAuthIsolation(targetId, env.OAUTH_KV);
    }
  }
}

export async function assertLegacyPreviewOAuthIsolation(target: CloudflareTarget, projectRoot: string, nativePreview: boolean) {
  const { latest, baseEnv, path } = await readLiveNativePreview(target.name, projectRoot, !nativePreview);
  if (baseEnv?.OAUTH_KV) throw new Error('PREVIEW_OAUTH_KV_NOT_ISOLATED');
  if (!nativePreview) {
    assertPreviewOAuthIsolation(target.oauthKvId, latest?.env?.OAUTH_KV);
    await assertPreviewHistoryOAuthIsolation(target.oauthKvId, path, projectRoot);
    if (target.vars.APP_ENV === 'production' && target.oauthKvId) {
      if (path) return verifyProductionWorkerDev(target, projectRoot);
      const canonicalUrl = URL.parse(target.vars.APP_BASE_URL ?? '');
      if (!canonicalUrl?.hostname.replace(/\.$/u, '').endsWith('.workers.dev')) return false;
      const errorCode = 'INBOUND_PRODUCTION_WORKERS_DEV_ORIGIN_MISMATCH';
      const { get } = cloudflareWorkerMetadata(projectRoot, errorCode);
      const account = await get<{ subdomain: string }>('subdomain');
      if (!account?.subdomain || canonicalUrl.origin !== `https://${target.name}.${account.subdomain}.workers.dev`) {
        throw new Error(errorCode);
      }
      return true;
    }
  }
}

export async function assertLiveNativePreview(
  target: CloudflareTarget, source: { previewDeploymentId: string; previewBuildLabel: string }, projectRoot: string,
  requireReadOnly = false
) {
  const { latest, baseEnv, path } = await readLiveNativePreview(target.name, projectRoot);
  const env = latest?.env;
  if (target.oauthKvId && baseEnv?.OAUTH_KV) throw new Error('PREVIEW_OAUTH_KV_NOT_ISOLATED');
  assertPreviewOAuthIsolation(target.oauthKvId, env?.OAUTH_KV);
  await assertPreviewHistoryOAuthIsolation(target.oauthKvId, path, projectRoot);
  const binding = env?.PRE_INBOUND_SETTINGS;
  const value = binding?.json;
  let reservationMatches = false;
  try {
    const settings = typeof value === 'string' ? JSON.parse(value) as Exclude<WorkerBindingMetadata['json'], string> : value;
    if (!binding || (settings && (settings.recipient === null || typeof settings.recipient === 'string'))) {
      reservationMatches = fixedReservationHash(settings?.recipient ?? undefined) === fixedReservationHash(target.vars.PRE_INBOUND_RECIPIENT);
    }
  } catch {
    // Treat invalid reservation metadata as a deployment mismatch.
  }
  if (latest?.id !== source.previewDeploymentId || env?.APP_ENV?.text !== 'preview' || env?.APP_VERSION?.text !== source.previewBuildLabel ||
      !reservationMatches ||
      routingD1Id(env?.DB?.database_id ?? env?.DB?.id) !== routingD1Id(target.preInbound?.databaseId) ||
      env?.BUCKET?.bucket_name !== target.preInbound?.bucket ||
      routingD1Id(env?.INBOUND_ROUTING_DB?.database_id ?? env?.INBOUND_ROUTING_DB?.id) !== routingD1Id(target.inboundRouting?.databaseId)) {
    throw new Error('INBOUND_PRODUCTION_PREVIEW_DEPLOYMENT_CHANGED');
  }
  try {
    const raw = env.INBOUND_ROUTING_SCOPE?.json;
    const scope = typeof raw === 'string' ? JSON.parse(raw) as Exclude<WorkerBindingMetadata['json'], string> : raw;
    if (scope?.environment === 'preview') {
      if (scope.readOnly === true && !env.CLOUDFLARE_EMAIL_ROUTING_TOKEN && !baseEnv?.CLOUDFLARE_EMAIL_ROUTING_TOKEN &&
          !baseEnv?.[cloudflareRuntimeSecret] && !usesSharedRoutingCredential(env[cloudflareRoutingMode]?.text) &&
          !usesSharedRoutingCredential((baseEnv?.[cloudflareRoutingMode] as WorkerBindingMetadata | undefined)?.text)) return 0;
      const capacity = scope.previewCatchAllCapacity;
      if (!requireReadOnly && scope.readOnly !== true && typeof capacity === 'number' && Number.isSafeInteger(capacity) && capacity > 0) return capacity;
    }
  } catch {
    // Invalid binding JSON cannot authorize writable PRE.
  }
  throw new Error('INBOUND_PRODUCTION_PREVIEW_DEPLOYMENT_CHANGED');
}

export async function assertLivePreviewForPublish(
  target: CloudflareTarget, source: { previewDeploymentId: string | null; managementEnabled: boolean }, projectRoot: string
) {
  const { latest, baseEnv } = await readLiveNativePreview(target.name, projectRoot);
  if (baseEnv?.OAUTH_KV) throw new Error('PREVIEW_OAUTH_KV_NOT_ISOLATED');
  if (baseEnv?.[cloudflareRuntimeSecret] ||
      usesSharedRoutingCredential((baseEnv?.[cloudflareRoutingMode] as WorkerBindingMetadata | undefined)?.text)) {
    throw new Error('INBOUND_PREVIEW_DEPLOYMENT_CHANGED');
  }
  if (source.previewDeploymentId === null) {
    if (latest || source.managementEnabled || ['CLOUDFLARE_EMAIL_ROUTING_TOKEN', 'DB', 'BUCKET',
      'INBOUND_ROUTING_DB', 'INBOUND_ROUTING_SCOPE', 'PRE_INBOUND_DB', 'PRE_INBOUND_BUCKET', 'PRE_INBOUND_SETTINGS']
      .some(name => Object.hasOwn(baseEnv ?? {}, name))) {
      throw new Error('INBOUND_PREVIEW_DEPLOYMENT_CHANGED');
    }
  } else {
    const env = latest?.env;
    const registry = routingD1Id(env?.INBOUND_ROUTING_DB?.database_id ?? env?.INBOUND_ROUTING_DB?.id);
    if (latest?.id !== source.previewDeploymentId || env?.APP_ENV?.text !== 'preview' ||
        routingD1Id(env?.DB?.database_id ?? env?.DB?.id) !== routingD1Id(target.databaseId) || env?.BUCKET?.bucket_name !== target.bucket ||
        (env?.INBOUND_ROUTING_DB && registry !== routingD1Id(target.inboundRouting?.databaseId)) ||
        (!source.managementEnabled && (env?.CLOUDFLARE_EMAIL_ROUTING_TOKEN || baseEnv?.CLOUDFLARE_EMAIL_ROUTING_TOKEN ||
          usesSharedRoutingCredential(env?.[cloudflareRoutingMode]?.text)))) {
      throw new Error('INBOUND_PREVIEW_DEPLOYMENT_CHANGED');
    }
  }
  if (source.managementEnabled) {
    const errorCode = 'INBOUND_PREVIEW_PRODUCTION_OBSERVER_NOT_CONFIGURED';
    const { get } = cloudflareWorkerMetadata(projectRoot, errorCode);
    const { schedules } = await get<{ schedules?: { cron: string }[] }>('scripts/' + encodeURIComponent(target.name) + '/schedules');
    if (!Array.isArray(schedules) || !schedules.every(schedule => typeof schedule?.cron === 'string')) throw new Error(errorCode);
    const capacity = catchAllRefreshCapacity(schedules.map(schedule => schedule.cron));
    if (!capacity) throw new Error(errorCode);
    const [claims] = await readReleaseD1Rows<{ count: number }>(
      target.inboundRouting?.databaseId,
      "SELECT count(*) AS count FROM inbound_routing_ownership WHERE kind = 'catch_all' AND environment = 'preview'",
      errorCode
    );
    if (!claims || !Number.isSafeInteger(claims.count) || claims.count > capacity) throw new Error(errorCode);
    return capacity;
  }
  await readReleaseD1Rows(target.inboundRouting?.databaseId,
    'SELECT kind, route_key, environment FROM inbound_routing_ownership LIMIT 0',
    'INBOUND_PREVIEW_ROUTING_REGISTRY_NOT_READY');
  return 0;
}

export function assertActiveProductionForPreview(target: CloudflareTarget, source: ReturnType<typeof assertSharedInboundPreview>) {
  const { version, binding, db, bucket, settings } = requireActiveProductionVersion(target.name, source.deploymentId);
  assertPreviewOAuthIsolation(target.oauthKvId, binding('OAUTH_KV'));
  if (db('DB') !== source.productionDb || bucket('BUCKET') !== source.productionBucket) {
    throw new Error('INBOUND_PREVIEW_PREFLIGHT_INVALID');
  }
  if (source.expectsDelivery) {
    const registryMatches = source.legacyFixedDelivery
      ? !binding('INBOUND_ROUTING_DB') && !binding('INBOUND_ROUTING_SCOPE')
      : db('INBOUND_ROUTING_DB') === routingD1Id(target.inboundRouting?.databaseId);
    if (!settings || !registryMatches ||
        db('PRE_INBOUND_DB') !== routingD1Id(target.databaseId) || bucket('PRE_INBOUND_BUCKET') !== target.bucket ||
        fixedReservationHash(settings.recipient ?? undefined) !== fixedReservationHash(target.vars.PRE_INBOUND_RECIPIENT)) {
      throw new Error('INBOUND_PREVIEW_PREFLIGHT_INVALID');
    }
  } else if (['INBOUND_ROUTING_DB', 'INBOUND_ROUTING_SCOPE', 'PRE_INBOUND_SETTINGS', 'PRE_INBOUND_DB', 'PRE_INBOUND_BUCKET'].some(name => binding(name))) {
    throw new Error('INBOUND_PREVIEW_PREFLIGHT_INVALID');
  }
  if (source.managementEnabled) {
    if (settings?.enabled !== true) throw new Error('INBOUND_PREVIEW_MANAGEMENT_REQUIRES_ACTIVE_DELIVERY');
    if (currentCatchAllCredential(version.bindings)?.type !== 'secret_text') {
      throw new Error('INBOUND_PREVIEW_PRODUCTION_OBSERVER_NOT_CONFIGURED');
    }
    const scope = readRoutingScope(binding('INBOUND_ROUTING_SCOPE')?.json);
    if (scope?.environment !== 'production' || scope.workerName !== target.name || scope.readOnly === true) {
      throw new Error('INBOUND_PREVIEW_MANAGEMENT_REQUIRES_ACTIVE_DELIVERY');
    }
  }
}

function sameStrings(left: string[], right: string[]) {
  return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
}

export function assertUnchangedProductionConfiguration(
  target: CloudflareTarget,
  active: { bindings: WorkerBindingMetadata[]; compatibilityDate?: string; compatibilityFlags: string[]; cron: string[] }
) {
  const { PRE_INBOUND_ENABLED: _enabled, PRE_INBOUND_RECIPIENT: _recipient, ...vars } = target.vars;
  const activeVars = active.bindings.filter(binding => binding.type === 'plain_text');
  const activeSecrets = active.bindings.filter(binding => binding.type === 'secret_text').map(binding => binding.name);
  const activeOAuth = active.bindings.find(binding => binding.name === 'OAUTH_KV');
  const preservedOAuth = activeOAuth
    ? activeOAuth.type === 'kv_namespace' && Boolean(target.oauthKvId) &&
      target.oauthKvId === (activeOAuth.namespace_id ?? activeOAuth.id)
    : target.oauthKvId === undefined;
  if (Object.keys(vars).length !== activeVars.length ||
      activeVars.some(binding => !Object.hasOwn(vars, binding.name) || vars[binding.name] !== binding.text) ||
      !preservedOAuth ||
      !sameStrings(target.secrets ?? [], activeSecrets) ||
      target.compatibilityDate !== active.compatibilityDate ||
      !sameStrings(target.compatibilityFlags, active.compatibilityFlags) || !sameStrings(target.cron, active.cron)) {
    throw new Error('INBOUND_PRODUCTION_CUTOVER_CONFIGURATION_CHANGED');
  }
}

interface ObservabilityMetadata {
  enabled?: boolean;
  head_sampling_rate?: number;
  persist?: boolean;
  invocation_logs?: boolean;
  destinations?: string[];
}

export async function verifyProductionWorkerDev(target: CloudflareTarget, projectRoot: string) {
  const errorCode = 'INBOUND_PRODUCTION_VERSION_URLS_NOT_DISABLED';
  const { get } = cloudflareWorkerMetadata(projectRoot, errorCode);
  const subdomain = await get<{ enabled?: boolean; previews_enabled?: boolean }>(
    'scripts/' + encodeURIComponent(target.name) + '/subdomain'
  );
  if (subdomain?.previews_enabled !== false || typeof subdomain.enabled !== 'boolean') throw new Error(errorCode);
  return subdomain.enabled;
}

const legacyRoutingSecrets = ['CLOUDFLARE_EMAIL_ROUTING_READ_TOKEN', 'CLOUDFLARE_EMAIL_ROUTING_TOKEN'];

function currentCatchAllCredential(bindings: WorkerBindingMetadata[]) {
  const shared = bindings.find(binding => binding.name === cloudflareRuntimeSecret);
  const mode = bindings.find(binding => binding.name === cloudflareRoutingMode)?.text;
  if (shared || mode !== undefined) return usesSharedRoutingCredential(mode) ? shared : undefined;
  const name = legacyRoutingSecrets.find(key => bindings.some(binding => binding.name === key));
  return bindings.find(binding => binding.name === name);
}

function catchAllRefreshCapacity(schedules: string[]) {
  return Math.max(0, ...schedules.map(schedule => {
    const minute = /^(\*|\*\/[1-5]?\d|[1-5]?\d)(?:\s+\*){4}$/u.exec(schedule.trim())?.[1];
    if (!minute) return 0;
    const minutesPerRun = minute === '*' ? 1 : minute.startsWith('*/') ? Number(minute.slice(2)) : 60;
    return minutesPerRun > 0 ? Math.floor((MAIL_HEALTH_REFRESH_WINDOW_MS - 1) / (minutesPerRun * 60_000)) : 0;
  }));
}

async function readReleaseD1Rows<T>(databaseId: string | undefined, sql: string, errorCode: string) {
  const { normalizeD1Output } = await import('./cloudflare-target.ts');
  const id = routingD1Id(databaseId);
  if (!id) throw new Error(errorCode);
  const directory = mkdtempSync(join(tmpdir(), 'flaremail-cutover-d1-'));
  try {
    const output = execFileSync('cf', ['d1', 'raw', id, '--sql', sql], {
      cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 12_000
    });
    const result = normalizeD1Output(JSON.parse(output)) as { success?: boolean; results?: T[] }[];
    const statement = result[0];
    if (statement?.success !== true || !Array.isArray(statement.results)) throw new Error(errorCode);
    return statement.results;
  } catch {
    throw new Error(errorCode);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function assertProductionOwnershipCoverage(target: CloudflareTarget) {
  const errorCode = 'INBOUND_PRODUCTION_ROUTING_INVENTORY_NOT_VERIFIED';
  const [production, preview, ownership] = await Promise.all([
    readReleaseInventory<Record<string, unknown>>(target.databaseId, identityClaimsSql, errorCode),
    readReleaseInventory<Record<string, unknown>>(target.preInbound?.databaseId, identityClaimsSql, errorCode),
    readReleaseInventory<Record<string, unknown>>(target.inboundRouting?.databaseId, ownershipClaimsSql, errorCode)
  ]);
  const reservation = target.vars.PRE_INBOUND_RECIPIENT ? normalizePreInboundRecipient(target.vars.PRE_INBOUND_RECIPIENT) : null;
  const plan = planIdentityClaims(production, preview, ownership, reservation);
  if (plan.additions.length || plan.conflicts.length) throw new Error(errorCode);
  if (reservation && target.vars.PRE_INBOUND_ENABLED === 'true') {
    const mailboxError = 'INBOUND_PRODUCTION_FIXED_PRE_MAILBOX_UNAVAILABLE';
    const eligible = await readReleaseInventory<{ email: string; worker_name: string }>(target.preInbound?.databaseId, `
      SELECT lower(a.email) AS email, d.worker_name
      FROM mail_addresses a
      JOIN mail_domains d ON d.id = a.domain_id AND d.owner_user_id = a.owner_user_id
      JOIN workspace_owner o ON o.singleton = 1 AND o.user_id = d.owner_user_id
      JOIN workspace_users u ON u.id = o.user_id
      WHERE a.lifecycle_status = 'active' AND a.receive_enabled = 1 AND a.routing_state IN ('active', 'imported')
        AND d.enabled = 1 AND lower(d.domain_name) = lower(substr(a.email, instr(a.email, '@') + 1))`, mailboxError);
    if (!eligible.some(row => row.email === reservation && row.worker_name === target.name)) throw new Error(mailboxError);
  }
}

async function readReleaseInventory<T>(databaseId: string | undefined, sql: string, errorCode: string) {
  const pageSize = 500;
  const rows: T[] = [];
  for (;;) {
    const page = await readReleaseD1Rows<T>(databaseId,
      `SELECT * FROM (${sql}) ORDER BY 1 COLLATE BINARY, 2 COLLATE BINARY LIMIT ${pageSize} OFFSET ${rows.length}`, errorCode);
    if (page.length > pageSize) throw new Error(errorCode);
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}

export async function assertProductionCatchAllRelease(
  target: CloudflareTarget, version: ReturnType<typeof assertActiveProductionForRelease>, projectRoot: string,
  requireCurrentObservations = true, previewCatchAllCapacity = 0
) {
  const errorCode = 'INBOUND_PRODUCTION_PREVIEW_CATCH_ALL_REFRESH_NOT_VERIFIED';
  const claims = await readReleaseD1Rows<{ route_key: string }>(target.inboundRouting?.databaseId,
    `SELECT route_key FROM inbound_routing_ownership WHERE kind = 'catch_all' AND environment = 'preview'`,
    'INBOUND_PRODUCTION_ROUTING_REGISTRY_NOT_READY');
  const domains = await readReleaseD1Rows<{ domain_name: string; worker_name: string; catch_all_target: string; catch_all_checked_at: string | null; last_error_code: string | null; last_error_at: string | null }>(
    target.preInbound?.databaseId,
    `SELECT lower(domain_name) AS domain_name, worker_name, catch_all_target, catch_all_checked_at, last_error_code, last_error_at
     FROM mail_domains WHERE enabled = 1 AND unknown_recipient_policy = 'collect'`,
    errorCode
  );
  const requiredCapacity = Math.max(domains.length, previewCatchAllCapacity);
  if (requiredCapacity) {
    if (catchAllRefreshCapacity(target.cron) < requiredCapacity) {
      throw new Error('INBOUND_PRODUCTION_PREVIEW_CATCH_ALL_CRON_CAPACITY');
    }
    const current = currentCatchAllCredential(version.bindings);
    const shared = target.secrets?.includes(cloudflareRuntimeSecret);
    const mode = target.vars[cloudflareRoutingMode];
    const candidate = shared || mode !== undefined
      ? (shared && usesSharedRoutingCredential(mode) ? cloudflareRuntimeSecret : undefined)
      : legacyRoutingSecrets.find(key => target.secrets?.includes(key));
    if (current?.type !== 'secret_text' || candidate !== current.name ||
        [cloudflareRuntimeSecret, ...legacyRoutingSecrets].some(key => Object.hasOwn(target.vars, key))) {
      throw new Error('INBOUND_PRODUCTION_PREVIEW_CATCH_ALL_CREDENTIAL_CHANGED');
    }
  }
  if (!requireCurrentObservations) return;
  const { get } = cloudflareWorkerMetadata(projectRoot, errorCode);
  const scheduleResult = await get<{ schedules?: { cron: string }[] }>('scripts/' + encodeURIComponent(target.name) + '/schedules');
  if (!Array.isArray(scheduleResult.schedules) || !scheduleResult.schedules.length ||
      scheduleResult.schedules.some(schedule => typeof schedule.cron !== 'string') || !Number.isFinite(version.deployedAt)) {
    throw new Error(errorCode);
  }
  assertUnchangedProductionConfiguration(target, { ...version, cron: scheduleResult.schedules.map(schedule => schedule.cron) });
  const owned = new Set(claims.map(claim => claim.route_key));
  const now = Date.now();
  if (domains.some(domain => !owned.has(domain.domain_name) || domain.worker_name !== target.name ||
      domain.catch_all_target !== 'this_worker' || domain.last_error_code !== PREVIEW_CATCH_ALL_CRON_VERIFIED ||
      domain.last_error_at !== domain.catch_all_checked_at || !isMailHealthFresh(domain.catch_all_checked_at, now) ||
      (version.routingReadOnly && Date.parse(domain.catch_all_checked_at ?? '') < version.deployedAt))) throw new Error(errorCode);
}

export async function readPauseObservability(
  target: CloudflareTarget, version: ReturnType<typeof assertActiveProductionForRelease>, projectRoot: string
) {
  const { get } = cloudflareWorkerMetadata(projectRoot, 'INBOUND_PRODUCTION_PAUSE_CONFIGURATION_UNAVAILABLE');
  const path = 'scripts/' + encodeURIComponent(target.name);
  const [{ schedules }, { observability }] = await Promise.all([
    get<{ schedules?: { cron: string }[] }>(path + '/schedules'),
    get<{ observability?: ObservabilityMetadata & {
      redact_query_string?: boolean;
      issues?: { enabled?: boolean };
      logs?: ObservabilityMetadata;
      traces?: ObservabilityMetadata;
    } }>(path + '/script-settings')
  ]);
  if (!Array.isArray(schedules) || schedules.some(schedule => typeof schedule.cron !== 'string')) {
    throw new Error('INBOUND_PRODUCTION_PAUSE_CONFIGURATION_UNAVAILABLE');
  }
  assertUnchangedProductionConfiguration(target, { ...version, cron: schedules.map(schedule => schedule.cron) });
  const sink = (value: ObservabilityMetadata) => ({
    enabled: value.enabled, headSamplingRate: value.head_sampling_rate,
    persist: value.persist, destinations: value.destinations
  });
  return observability ? {
    enabled: observability.enabled ?? false, headSamplingRate: observability.head_sampling_rate,
    redactQueryString: observability.redact_query_string, issues: observability.issues ?? undefined,
    logs: observability.logs ? { ...sink(observability.logs), invocationLogs: observability.logs.invocation_logs } : undefined,
    traces: observability.traces ? sink(observability.traces) : undefined
  } : { enabled: false };
}

export function assertActiveProductionForRelease(target: CloudflareTarget, source: ReturnType<typeof assertSharedInboundProduction>) {
  const { version, binding, db, bucket, settings } = requireActiveProductionVersion(target.name, source.deploymentId);
  if (db('DB') !== routingD1Id(target.databaseId) || bucket('BUCKET') !== target.bucket) {
    throw new Error('INBOUND_PRODUCTION_DEPLOYMENT_CHANGED');
  }
  const existingRegistry = db('INBOUND_ROUTING_DB');
  const scope = readRoutingScope(binding('INBOUND_ROUTING_SCOPE')?.json);
  const routingReadOnly = scope?.environment === 'production' && scope.readOnly === true;
  const legacyFixedUpgrade = source.protecting && Boolean(settings?.recipient) &&
    !binding('INBOUND_ROUTING_DB') && !binding('INBOUND_ROUTING_SCOPE');
  if (source.protectVersionId || source.maintaining || source.pauseOnly || source.resuming ||
      ['INBOUND_ROUTING_DB', 'INBOUND_ROUTING_SCOPE', 'PRE_INBOUND_SETTINGS'].some(name => binding(name))) {
    if (!settings || (!legacyFixedUpgrade && existingRegistry !== routingD1Id(target.inboundRouting?.databaseId)) ||
        db('PRE_INBOUND_DB') !== routingD1Id(target.preInbound?.databaseId) || bucket('PRE_INBOUND_BUCKET') !== target.preInbound?.bucket ||
        fixedReservationHash(settings.recipient ?? undefined) !== fixedReservationHash(target.vars.PRE_INBOUND_RECIPIENT) ||
        (source.protectVersionId && (version.id !== source.protectVersionId || settings.enabled !== false || !routingReadOnly)) ||
        (source.maintaining && settings.enabled !== true) ||
        (source.resuming && (settings.enabled !== false || scope?.environment !== 'production' || routingReadOnly || binding('APP_VERSION')?.text !== target.vars.APP_VERSION)) ||
        (source.pauseOnly && (settings.enabled !== true || binding('APP_VERSION')?.text !== target.vars.APP_VERSION))) {
      throw new Error('INBOUND_PRODUCTION_ACTIVE_PROTECTION_REQUIRED');
    }
  }
  return { ...version, routingReadOnly };
}
