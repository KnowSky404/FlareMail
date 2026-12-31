import type { PageServerLoad } from './$types';
import type { CloudflareEnv } from '$lib/server/cloudflare';
import type { MailboxSection } from '$lib/domain/mail';
import { loadWorkspaceSnapshot } from '$lib/server/workspace';
import { parseMailboxQuery } from '$lib/server/workspace/mailbox-query';
import { parseBoolean } from '$lib/server/config/env';
import { telegramConfigurationSummary } from '$lib/server/telegram/config';
import { ApiError, classifyRuntimeError, runtimeUnavailableState } from '$lib/server/http/api';
import type { RuntimeState } from '$lib/domain/runtime-state';

const mailFolders: MailboxSection[] = ['inbox', 'sent', 'drafts', 'archive', 'starred', 'label'];

function safeRuntimeDiagnostics(env: CloudflareEnv) {
  const provider = env.OUTBOUND_PROVIDER?.trim().toLowerCase() ?? '';
  const telegram = telegramConfigurationSummary(env);
  return {
    environment: env.APP_ENV?.trim() || 'development',
    d1Configured: Boolean(env.DB),
    r2Configured: Boolean(env.BUCKET),
    outboundConfigured: provider === 'resend' ? Boolean(env.RESEND_API_KEY?.trim()) : /^(demo|fake)$/u.test(provider),
    outboundMode: provider === 'resend' ? 'Resend' : /^(demo|fake)$/u.test(provider) ? '开发假服务' : '未配置',
    webhookConfigured: Boolean(env.RESEND_WEBHOOK_SECRET?.trim()),
    senderConfigured: false,
    autoReplyEnabled: parseBoolean(env.AUTO_REPLY_ENABLED),
    notificationEnabled: parseBoolean(env.INBOUND_NOTIFICATION_ENABLED),
    telegramEnabled: telegram.enabled,
    telegramConfigured: telegram.configured
  };
}

function requestedFolder(value: string | null): MailboxSection {
  return mailFolders.includes(value as MailboxSection) ? value as MailboxSection : 'inbox';
}

export const load: PageServerLoad = async ({ platform, locals, url }) => {
  const projectVersion = __FLAREMAIL_RELEASE_VERSION__;
  const env = platform?.env as CloudflareEnv | undefined;
  const dbBound = Boolean(env?.DB);
  const bucketBound = Boolean(env?.BUCKET);
  const context = locals.workspaceSession;
  const authMode = locals.authMode ?? 'local';
  const authConfigured = locals.authConfigured ?? false;
  const requestId = locals.requestId ?? crypto.randomUUID();

  const emptyData = (runtimeState: RuntimeState) => ({
    projectVersion,
    dbBound,
    bucketBound,
    snapshotIdentity: requestId,
    workspace: null,
    runtimeDiagnostics: null,
    schemaReady: runtimeState.state === 'ready',
    runtimeState,
    authMode,
    authConfigured,
    totalMessages: 0,
    lastSubject: null,
    lastTimestamp: null
  });

  if (locals.runtimeState) {
    return emptyData(locals.runtimeState);
  }

  if (!env?.DB) {
    return emptyData(runtimeUnavailableState(new Error('D1 binding is unavailable.'), requestId));
  }

  if (!context) {
    return emptyData({ state: 'unauthenticated', requestId });
  }

  try {
    const activeFolder = requestedFolder(url.searchParams.get('folder'));
    const params = new URLSearchParams({ limit: '40', folder: activeFolder });
    for (const key of ['q', 'filter', 'status', 'identity', 'label', 'category']) {
      const value = url.searchParams.get(key);
      if (value) params.set(key, value);
    }
    const activeQuery = parseMailboxQuery(params);
    const loaded = await loadWorkspaceSnapshot(env, context, {
      activeFolder,
      limit: activeQuery.limit,
      query: activeQuery.query,
      filter: activeQuery.filter,
      identityFilter: activeQuery.identityFilter,
      deliveryStatus: activeQuery.deliveryStatus,
      category: activeQuery.category,
      labelId: activeQuery.labelId
    });
    const workspace = loaded.workspace;
    const latest = workspace.activePage.messages[0] ?? null;

    return {
      projectVersion,
      dbBound,
      bucketBound,
      snapshotIdentity: requestId,
      workspace,
      runtimeDiagnostics: safeRuntimeDiagnostics(env),
      schemaReady: true,
      runtimeState: { state: 'ready' as const, requestId },
      authMode,
      authConfigured,
      totalMessages: workspace.metrics.inboxCount + workspace.metrics.sentCount,
      lastSubject: latest?.subject ?? null,
      lastTimestamp: latest?.sentAt ?? null
    };
  } catch (error) {
    // A reload can capture a half-typed shallow URL. Only the authenticated
    // page gets an editor. Do not retry without q or fetch a linked message.
    if (error instanceof ApiError && (error.code === 'INVALID_SEARCH_QUERY' || error.code === 'QUERY_TOO_LONG')) {
      return { ...emptyData({ state: 'ready', requestId }), invalidSearch: true };
    }
    const classified = classifyRuntimeError(error);
    if (classified.status < 500) throw error;
    const runtimeState = runtimeUnavailableState(classified, requestId);
    console.error(JSON.stringify({
      level: 'error',
      event: 'page_load_failed',
      requestId,
      path: url.pathname,
      code: runtimeState.code,
      errorName: error instanceof Error ? error.name : 'UnknownError'
    }));
    return emptyData(runtimeState);
  }
};
