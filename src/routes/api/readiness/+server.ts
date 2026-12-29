import { hasStagedRealSendStorage,hasRealSubmissionStorage } from '$lib/server/db/real-send';
import { hasDraftLineageStorage } from '$lib/server/db/draft-lineage';
import { hasHistoricalRealDeliveryStorage } from '$lib/server/db/real-send-delivery';
import { hasSendStorage } from '$lib/server/db/confirmed-send';
import { hasFileStorage } from '$lib/server/db/draft-files';
import { hasCreateStorage } from '$lib/server/db/draft-create';
import { hasCompositionStorage } from '$lib/server/db/composition';
import { hasFilingStorage, hasOrganizationStorage } from '$lib/server/db/organization';
import { hasRestoreStorage } from '$lib/server/db/trash-restore';
import { emailRoutingToken } from '$lib/server/cloudflare-credentials';
import { json } from '@sveltejs/kit';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import { validateEnvironment } from '$lib/server/config/env';
import { mailHealthState, previewCatchAllError } from '$lib/domain/mail/health';
import { listManagedMailDomains } from '$lib/server/db/mail-identities';
import { isSupportedWorkspaceSchemaVersion, isWorkspaceRuntimeSchemaVersion } from '$lib/server/db/schema-version';
import { hasInteractiveTelegramTables } from '$lib/server/db/telegram';
import { isValidResendWebhookSecret } from '$lib/server/resend-webhook';
import { realV2SubmissionPolicy } from '$lib/server/outbound/real-v2-policy';
import { findWorkspaceOwnerId } from '$lib/server/db/users';
import { readInboundRouting } from '$lib/server/inbound/routing-ownership';
import { readPreInboundBindings } from '$lib/server/inbound/pre-inbound';
import { getRequestId, withApiHandler } from '$lib/server/http/api';
import { requireWorkspaceSession } from '$lib/server/workspace-api';
import type { RequestHandler } from './$types';

const REQUIRED_TABLES = [
  'email_messages',
  'workspace_users',
  'workspace_owner',
  'workspace_auth_credentials',
  'workspace_sessions',
  'mail_domains',
  'mail_addresses',
  'workspace_messages',
  'workspace_drafts',
  'mail_labels',
  'mail_message_labels',
  'workspace_email_states',
  'blocked_senders',
  'workspace_settings',
  'workspace_outbound_statuses',
  'workspace_attachments',
  'workspace_delivery_statuses',
  'workspace_delivery_attention',
  'workspace_delivery_attention_clock',
  'workspace_login_rate_limits',
  'workspace_outbound_rate_limits',
  'workspace_outbound_receipts',
  'workspace_outbound_events',
  'workspace_inbound_ingest_claims',
  'workspace_delivery_attempts',
  'mail_body_objects',
  'workspace_r2_cleanup_queue',
  'workspace_schema_metadata',
  'workspace_telegram_bindings',
  'workspace_telegram_bind_challenges',
  'workspace_telegram_updates',
  'workspace_telegram_deliveries',
  'workspace_telegram_rate_limits',
  'workspace_telegram_delivery_limits'
] as const;

async function hasSupportedWorkspaceSchema(db: D1Database) {
  const placeholders = REQUIRED_TABLES.map(() => '?').join(', ');
  const tables = await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`)
    .bind(...REQUIRED_TABLES).all<{ name: string }>();
  const version = await db.prepare('SELECT schema_version FROM workspace_schema_metadata WHERE schema_name = ?')
    .bind('flaremail').first<{ schema_version: number }>();
  if ((tables.results?.length ?? 0) !== REQUIRED_TABLES.length || !isWorkspaceRuntimeSchemaVersion(version?.schema_version)) return false;
  if (version.schema_version >= 45 && !await db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_draft_text_operations'").first()) return false;
  if (version.schema_version >= 46 && !await hasRestoreStorage(db)) return false;
  if (version.schema_version >= 47 && !await hasOrganizationStorage(db)) return false;
  if (version.schema_version >= 48 && !await hasCompositionStorage(db)) return false;
  if (version.schema_version >= 49 && !await hasCreateStorage(db)) return false;
  if (version.schema_version >= 50 && !await hasFileStorage(db)) return false;
  if ((version.schema_version === 51 || version.schema_version === 52) && !await hasSendStorage(db)) return false;
  if (version.schema_version >= 52 && !await hasFilingStorage(db)) return false;
  if (version.schema_version >= 53 && !await hasStagedRealSendStorage(db)) return false;
  if (version.schema_version >= 54 && !await hasHistoricalRealDeliveryStorage(db)) return false;
  if (version.schema_version === 56 && !await hasDraftLineageStorage(db)) return false;
  return !isSupportedWorkspaceSchemaVersion(version?.schema_version) || await hasInteractiveTelegramTables(db);
}

export const GET: RequestHandler = withApiHandler(async (event) => {
  const session = requireWorkspaceSession(event);
  const requestId = getRequestId(event);
  const systemOnly = event.url.searchParams.get('scope') === 'system';
  const { platform } = event;
  const env = platform?.env as CloudflareEnv | undefined;
  const validation = validateEnvironment((env ?? {}) as unknown as Record<string, unknown>);
  const usesResend = validation.config.outboundProvider?.toLowerCase() === 'resend';
  const realV2Requested = systemOnly && env?.REAL_V2_ENABLED === 'true';
  const invalidRealV2Flag = systemOnly && env?.REAL_V2_ENABLED !== undefined &&
    env.REAL_V2_ENABLED !== 'true' && env.REAL_V2_ENABLED !== 'false';
  const realPolicy = realV2Requested && env?.REAL_V2_OWNER_USER_ID
    ? realV2SubmissionPolicy(env,env.REAL_V2_OWNER_USER_ID) : null;
  // Old <=52 checks remain intact unless the dedicated real-v2 mode is
  // deliberately selected. Invalid V2 never falls back to a legacy provider.
  const resendKeyMissing = systemOnly && !realV2Requested && usesResend && !validation.config.hasResendApiKey;
  const productionSystem = systemOnly && validation.config.appEnv === 'production';
  const sendProviderMissing = productionSystem && !realV2Requested && !validation.config.outboundProvider;
  const resendPreview = systemOnly && validation.config.appEnv === 'preview' && usesResend;
  const signingSecret = env?.RESEND_WEBHOOK_SECRET?.trim() ?? '';
  const resendWebhookInvalid = !realV2Requested && (productionSystem || resendPreview) && !isValidResendWebhookSecret(signingSecret);
  let configurationReady = validation.ok && !resendKeyMissing && !resendWebhookInvalid && !sendProviderMissing &&
    !invalidRealV2Flag && (!realV2Requested || realPolicy!==null);
  if (!configurationReady) {
    console.error(JSON.stringify({
      level: 'error', event: 'readiness_check_failed', requestId, code: 'CONFIG_INVALID',
      diagnostics: [
        ...validation.errors.map(({ code }) => code),
        ...(resendKeyMissing ? ['missing_resend_api_key'] : []),
        ...(sendProviderMissing ? ['missing_outbound_provider'] : []),
        ...(resendWebhookInvalid ? [signingSecret ? 'invalid_resend_webhook_secret' : 'missing_resend_webhook_secret'] : []),
        ...(invalidRealV2Flag || (realV2Requested&&!realPolicy) ? ['invalid_real_v2_policy'] : [])
      ]
    }));
  }
  let r2Ready = !systemOnly;
  if (systemOnly && configurationReady && env?.BUCKET) {
    try {
      await env.BUCKET.head('health/readiness-probe');
      r2Ready = true;
    } catch {
      console.error(JSON.stringify({ level: 'error', event: 'readiness_check_failed', requestId, code: 'R2_UNAVAILABLE' }));
    }
  }
  let schemaReady = false;
  let schemaCode: 'D1_UNAVAILABLE' | 'SCHEMA_NOT_READY' = 'D1_UNAVAILABLE';
  let cleanupQueue: { pending: number; processing: number; retryable: number; manualReview: number; staleProcessing: number } | undefined;
  let mailHealth: Array<Record<string, unknown>> | undefined;
  let inboundRouting: { environment: 'production' | 'preview'; readOnly: boolean } | undefined;
  let inboundRoutingReady = true;
  const now = new Date();
  const nowMs = now.getTime();

  if (env?.DB) {
    try {
      schemaReady = await hasSupportedWorkspaceSchema(env.DB);
      schemaCode = 'SCHEMA_NOT_READY';
      if(schemaReady&&systemOnly){
        if(realV2Requested){
          // Exact complete 55 only. This read-only readiness check neither
          // calls Resend nor asserts live provider/recipient delivery evidence.
          schemaReady=await hasRealSubmissionStorage(env.DB);
          if(!env.REAL_V2_OWNER_USER_ID||await findWorkspaceOwnerId(env.DB)!==env.REAL_V2_OWNER_USER_ID){
            configurationReady=false;
            console.error(JSON.stringify({level:'error',event:'readiness_check_failed',requestId,code:'CONFIG_INVALID',diagnostics:['real_v2_owner_mismatch']}));
          }
        }else if((productionSystem||resendPreview)&&usesResend){
          const marker=await env.DB.prepare("SELECT schema_version FROM workspace_schema_metadata WHERE schema_name='flaremail'").first<{schema_version:number}>();
          if((marker?.schema_version??0)>=53){
            configurationReady=false;
            console.error(JSON.stringify({level:'error',event:'readiness_check_failed',requestId,code:'CONFIG_INVALID',diagnostics:['legacy_outbound_not_supported_on_real_schema']}));
          }
        }
      }
      if (schemaReady && !systemOnly) {
        const queue = await env.DB.prepare(`
          SELECT
            SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
            SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END) AS processing,
            SUM(CASE WHEN status = 'retryable' THEN 1 ELSE 0 END) AS retryable,
            SUM(CASE WHEN status = 'manual_review' THEN 1 ELSE 0 END) AS manual_review,
            SUM(CASE WHEN status = 'processing' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? THEN 1 ELSE 0 END) AS stale_processing
          FROM workspace_r2_cleanup_queue
        `).bind(new Date().toISOString()).first<{ pending: number | null; processing: number | null; retryable: number | null; manual_review: number | null; stale_processing: number | null }>();
        cleanupQueue = {
          pending: Number(queue?.pending ?? 0),
          processing: Number(queue?.processing ?? 0),
          retryable: Number(queue?.retryable ?? 0),
          manualReview: Number(queue?.manual_review ?? 0),
          staleProcessing: Number(queue?.stale_processing ?? 0)
        };
        const domains = await listManagedMailDomains(env.DB, session.userId);
        mailHealth = domains.map((domain) => ({
          domainId: domain.id,
          domainName: domain.domain_name,
          enabled: Boolean(domain.enabled),
          unknownRecipientPolicy: domain.unknown_recipient_policy,
          catchAllTarget: domain.catch_all_target,
          cloudflare: {
            state: mailHealthState({
              configured: Boolean(emailRoutingToken(env)),
              checkedAt: domain.cloudflare_checked_at,
              leaseExpiresAt: domain.cloudflare_check_expires_at,
              errorCode: domain.cloudflare_error_code,
              nowMs
            }),
            checkedAt: domain.cloudflare_checked_at,
            catchAllCheckedAt: domain.catch_all_checked_at,
            catchAllRefreshError: previewCatchAllError(domain.last_error_code, domain.last_error_at),
            nextCheckAt: domain.cloudflare_next_check_at,
            lastFailureAt: domain.cloudflare_error_at,
            errorCode: domain.cloudflare_error_code
          },
          resend: {
            state: mailHealthState({
              configured: Boolean(env?.RESEND_API_KEY?.trim()),
              checkedAt: domain.resend_checked_at,
              leaseExpiresAt: domain.resend_check_expires_at,
              errorCode: domain.resend_error_code,
              nowMs
            }),
            checkedAt: domain.resend_checked_at,
            nextCheckAt: domain.resend_next_check_at,
            lastFailureAt: domain.resend_error_at,
            errorCode: domain.resend_error_code,
            status: domain.resend_status,
            sendingStatus: domain.resend_sending_status
          }
        }));
      }
    } catch {
      schemaReady = false;
      schemaCode = 'D1_UNAVAILABLE';
      console.error(JSON.stringify({
        level: 'error',
        event: 'readiness_check_failed',
        requestId,
        code: schemaCode
      }));
    }
  }

  if (env) {
    try {
      const routing = readInboundRouting(env);
      const { appEnv } = validation.config;
      if (routing && (appEnv === 'production' || appEnv === 'preview') && routing.environment !== appEnv) {
        throw new Error('INBOUND_ROUTING_CONFIGURATION_INVALID');
      }
      if (appEnv === 'production' || (routing?.environment !== 'preview' && env.PRE_INBOUND_SETTINGS?.previewApp !== true && appEnv !== 'preview')) {
        const delivery = readPreInboundBindings(env.PRE_INBOUND_SETTINGS, typeof env.PRE_INBOUND_DB?.prepare === 'function',
          typeof env.PRE_INBOUND_BUCKET?.put === 'function', routing?.environment === 'production');
        if (delivery?.enabled && (!env.PRE_INBOUND_DB || !await hasSupportedWorkspaceSchema(env.PRE_INBOUND_DB))) {
          throw new Error('PRE_INBOUND_SCHEMA_NOT_READY');
        }
      }
      if (routing) {
        await routing.db.prepare('SELECT kind FROM inbound_routing_ownership LIMIT 1').first();
        inboundRouting = { environment: routing.environment, readOnly: env.INBOUND_ROUTING_SCOPE?.readOnly === true };
      }
    } catch {
      inboundRoutingReady = false;
    }
  }
  const ok = configurationReady && schemaReady && r2Ready && inboundRoutingReady;
  const errorCode = !configurationReady ? 'CONFIG_INVALID' : !schemaReady ? schemaCode : !r2Ready ? 'R2_UNAVAILABLE' : 'INBOUND_ROUTING_NOT_READY';
  return json({
    ok,
    version: env?.APP_VERSION ?? 'development',
    timestamp: now.toISOString(),
    requestId,
    ...(cleanupQueue && schemaReady ? { cleanupQueue } : {}),
    ...(mailHealth && schemaReady ? { mailHealth } : {}),
    ...(inboundRouting ? { inboundRouting } : {}),
    ...(ok ? {} : {
      error: {
        code: errorCode,
        message: errorCode === 'CONFIG_INVALID' ? '服务配置尚未完成。'
          : errorCode === 'D1_UNAVAILABLE' ? '工作区数据服务暂时不可用。'
          : errorCode === 'R2_UNAVAILABLE' ? '文件存储服务暂时不可用。'
          : errorCode === 'INBOUND_ROUTING_NOT_READY' ? '收信归属库尚未就绪。' : '服务数据结构尚未就绪。',
        retryable: errorCode !== 'CONFIG_INVALID'
      }
    })
  }, { status: ok ? 200 : 503, headers: { 'cache-control': 'no-store', 'x-request-id': requestId } });
});
