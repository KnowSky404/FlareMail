<script lang="ts">
  import { formatApiError } from '$lib/client/api-error';
  import { LatestRequest } from '$lib/client/latest-request';
  import { onMount, untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { activeOverlay } from '$lib/components/ui/overlay';
  import { MessageFlagsController, ReadActivationController, beginReaderReturn } from '$lib/client/message-flags-controller';
  import type { PageData } from './$types';
  import { parseMailSearchQuery, type DeliveryAttentionAction, type DeliveryDetail, type InboundMessageDetail, type MailAttachmentSummary, type MailMessage } from '$lib/domain/mail';
  import MessageDetail from '$lib/components/mail/MessageDetail.svelte';
  import AuthExpiredNotice from '$lib/components/mail/AuthExpiredNotice.svelte';
  import LanguageSwitcher from '$lib/components/shell/LanguageSwitcher.svelte';
  import { readWorkspaceUrl } from '$lib/client/workspace-url-controller';
  import { ClientApiError } from '$lib/client/api';
  import {
    setInboxCategory,
    fetchDeliveryDetail,
    fetchInboundDetail,
    fetchMessageBody,
    fetchWorkspaceMessage,
    fetchWorkspaceSession,
    mutateDeliveryAttention,
    refreshDeliveryAttentionSummary,
    updateMessageFlags
  } from '$lib/client/workspace-api';
  import {
    AUTH_EXPIRED_EVENT,
    clearClientAuthExpired,
    createAuthSessionChannel,
    isClientAuthExpired,
    markClientAuthExpired,
    openReauthenticationTab,
    type AuthExpirySource
  } from '$lib/client/auth-session';
  import { createWorkspaceSync } from '$lib/client/workspace-sync';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  let { data }: { data: PageData } = $props();
  const i18n = useLocale();
  const { t } = i18n;
  let messageOverride = $state<MailMessage | null>(null);
  const message = $derived(messageOverride ?? data.message);

  let inboundDetail = $state<InboundMessageDetail | null>(null);
  let inboundDetailError = $state('');
  let inboundDetailPending = $state(false);
  let workspaceBody = $state<string | null>(null);
  let workspaceAttachments = $state<MailAttachmentSummary[]>([]);
  let workspaceBodyError = $state('');
  let workspaceBodyPending = $state(false);
  let deliveryDetail = $state<DeliveryDetail | null>(null);
  let deliveryDetailError = $state('');
  let deliveryDetailPending = $state(false);
  let deliveryReplayPending = $state(false);
  let deliveryReplayError = $state(false);
  let attentionPending = $state(false);
  const deliveryRequest = new LatestRequest();
  let deliveryDetailCheckedAt = 0;
  let mutationPending = $state(false);
  let mutationError = $state('');
  let statusRefreshError = $state(false);
  let authExpired = $state(false);
  let authRecoveryPending = $state(false);
  let authRecoveryError = $state('');
  let authSessionSync: ReturnType<typeof createAuthSessionChannel> | null = null;
  let activeController: AbortController | null = null;
  let mounted = $state(false);
  let flagRevision = 0;
  let refreshRevision = 0;
  let refreshPending = false;
  const readActivation = new ReadActivationController();
  let readActivationRevision = $state(0);
  let readDocumentVisible = $state(false);
  let readGeneration = 0;
  let authRecoveryPromise: Promise<boolean> | null = null;
  let pending = $derived(authExpired || inboundDetailPending || workspaceBodyPending || deliveryDetailPending || deliveryReplayPending || mutationPending);

  const errorMessage = (value: unknown, fallback: string) =>
    formatApiError(value, t, fallback);

  const flagController = new MessageFlagsController({
    onPatch: (id, patch) => { if (id === message.id && id === data.message.id) { flagRevision++; messageOverride = { ...message, ...patch }; } },
    onConfirmed: (result) => sync?.publish({ type: 'message-updated', id: result.message.id }),
    onError: (error) => { mutationError = errorMessage(error, t('mail.flagUpdateError')); },
    onSettled: () => {
      mutationPending = flagController.busy;
      if (!flagController.busy && refreshPending && mounted && !authExpired) {
        refreshPending = false;
        void refreshMessageFromWorkspace();
      }
    }
  });

  async function updateFlags(patch: { read?: boolean; starred?: boolean }, canSend?: () => boolean) {
    const current = message;
    if (!canSend && patch.read !== undefined) readActivation.suppress(current.id);
    mutationPending = true;
    mutationError = '';
    await flagController.update(current, patch, () => updateMessageFlags(current.id, patch), canSend);
  }

  const readerScope = () => JSON.stringify([data.profile.email, data.message.id, data.message.source, data.message.folder, data.backHref]);
  function currentReadContext() {
    const scope = readWorkspaceUrl(new URL(data.backHref, 'http://localhost'));
    return {
      generation: readGeneration,
      scope: readerScope(),
      selectedId: data.message.id,
      message: message.id === data.message.id ? message : null,
      eligible: mounted && !authExpired && scope.section !== 'trash' &&
        !parseMailSearchQuery(scope.query).filters.is.includes('trash'),
      foreground: readDocumentVisible && !$activeOverlay
    };
  }

  async function sendAutomaticRead(claim: NonNullable<ReturnType<typeof readActivation.observe>>) {
    while (flagController.busy) {
      await flagController.flush();
      if (!readActivation.isCurrent(claim, currentReadContext())) return;
    }
    const context = currentReadContext();
    if (!readActivation.isCurrent(claim, context) || !context.message || context.message.read) return;
    await updateFlags({ read: true }, () => readActivation.isCurrent(claim, currentReadContext()));
  }

  $effect(() => {
    void readActivationRevision;
    const context = currentReadContext();
    untrack(() => {
      const claim = readActivation.observe(context);
      if (claim) void sendAutomaticRead(claim);
    });
  });

  let sync: ReturnType<typeof createWorkspaceSync> | null = null;

  async function refreshMessageFromWorkspace() {
    const current = ++refreshRevision;
    if (flagController.busy) { refreshPending = true; return; }
    try {
      const revision = flagRevision;
      const result = await fetchWorkspaceMessage(message.id, activeController?.signal);
      if (!mounted || authExpired || current !== refreshRevision) return;
      if (flagController.busy) { refreshPending = true; return; }
      if (revision !== flagRevision) { void refreshMessageFromWorkspace(); return; }
      const fresh = result.message;
      const lastEventAt = deliveryDetail?.lastEventAt ?? message.deliveryLastEventAt;
      const receiptChanged = fresh.folder === 'sent' &&
        ((deliveryDetail?.status ?? message.deliveryStatus) !== fresh.deliveryStatus ||
          (fresh.deliveryLastEventAt && (!lastEventAt || fresh.deliveryLastEventAt > lastEventAt)));
      messageOverride = fresh;
      statusRefreshError = false;
      if (receiptChanged) {
        deliveryDetail = null;
        void reloadDeliveryDetail();
      }
    } catch (error) {
      if (!mounted || authExpired || current !== refreshRevision) return;
      if (error instanceof ClientApiError && error.code === 'AUTH_SESSION_EXPIRED') return;
      if (error instanceof ClientApiError && [401, 403, 404].includes(error.status)) {
        window.location.assign(data.backHref);
        return;
      }
      statusRefreshError = true;
    }
  }

  function enterAuthExpired(source: AuthExpirySource) {
    if (authExpired) return;
    authExpired = true;
    readGeneration++;
    refreshRevision++;
    refreshPending = false;
    statusRefreshError = false;
    flagController.reset();
    readActivation.reset();
    mutationPending = false;
    attentionPending = false;
    deliveryRequest.cancel();
    deliveryDetailPending = false;
    deliveryReplayPending = false;
    deliveryReplayError = false;
    authRecoveryError = '';
    activeController?.abort();
    activeController = null;
    if (source !== 'other-tab') authSessionSync?.publish({ type: 'expired' });
  }

  async function reloadReaderContent(signal: AbortSignal) {
    const fresh = await fetchWorkspaceMessage(message.id, signal);
    if (signal.aborted || !mounted) return;
    messageOverride = fresh.message;
    statusRefreshError = false;

    if (fresh.message.source === 'inbound') {
      inboundDetailPending = true;
      try {
        const result = await fetchInboundDetail(fresh.message.id, signal);
        if (!signal.aborted && mounted) {
          inboundDetail = result.detail;
          inboundDetailError = '';
        }
      } finally {
        if (!signal.aborted && mounted) inboundDetailPending = false;
      }
      return;
    }

    workspaceBodyPending = true;
    try {
      const result = await fetchMessageBody(fresh.message, signal);
      if (!signal.aborted && mounted) {
        workspaceBody = result.body;
        workspaceAttachments = result.attachments;
        workspaceBodyError = '';
      }
    } finally {
      if (!signal.aborted && mounted) workspaceBodyPending = false;
    }

    if (fresh.message.folder === 'sent') await reloadDeliveryDetail();
  }

  async function reloadDeliveryDetail() {
    if (!mounted || authExpired || message.folder !== 'sent') return;
    const request = deliveryRequest.begin();
    deliveryDetailPending = true;
    deliveryDetailError = '';
    try {
      const result = await fetchDeliveryDetail(message.id, request.signal);
      if (request.isCurrent()) {
        deliveryDetail = result.detail;
        deliveryDetailCheckedAt = Date.now();
      }
    } catch (error) {
      if (request.isCurrent()) deliveryDetailError = errorMessage(error, t('mail.deliveryDetailFailed'));
    } finally {
      if (request.isCurrent()) deliveryDetailPending = false;
    }
  }

  async function refreshDeliveryDetail() {
    if (!mounted || authExpired || message.folder !== 'sent' || !activeController || deliveryReplayPending) return;
    const { signal } = activeController;
    const id = message.id;
    const isCurrent = () => mounted && !authExpired && !signal.aborted && message.id === id;
    deliveryReplayPending = true;
    deliveryReplayError = false;
    try {
      const result = await refreshDeliveryAttentionSummary({ signal, messageId: id }).catch(() => null);
      if (signal.aborted) return;
      if (result?.replayed) sync?.publish({ type: 'mailbox-refresh', id, delivery: true });
      if (!isCurrent()) return;
      await reloadDeliveryDetail();
      if (isCurrent()) deliveryReplayError = !result || result.replayFailed === true;
    } finally {
      if (!signal.aborted) deliveryReplayPending = false;
    }
  }

  async function changeAttention(action: DeliveryAttentionAction, id: string) {
    if (authExpired || attentionPending || !activeController) return false;
    const signal = activeController.signal;
    attentionPending = true;
    mutationError = '';
    try {
      await mutateDeliveryAttention(action, signal);
      if (signal.aborted) return false;
      sync?.publish({ type: 'delivery-attention-changed', id });
      await reloadDeliveryDetail();
      return true;
    } catch (error) {
      if (!signal.aborted) {
        const changed = error instanceof ClientApiError && [404, 409].includes(error.status);
        mutationError = t(changed ? 'attention.changed' : 'attention.actionFailed');
        if (changed) await reloadDeliveryDetail();
      }
      return false;
    } finally {
      if (!signal.aborted) attentionPending = false;
    }
  }

  async function recoverExpiredSession(): Promise<boolean> {
    if (!authExpired) return true;
    if (authRecoveryPromise) return authRecoveryPromise;
    authRecoveryPending = true;
    authRecoveryError = '';
    const operation = (async () => {
      try {
        const result = await fetchWorkspaceSession({ allowAfterAuthExpiry: true });
        if (!result.authenticated || !result.workspace) {
          authRecoveryError = t('auth.sessionNotRestored');
          return false;
        }
        clearClientAuthExpired();
        authExpired = false;
        authSessionSync?.publish({ type: 'authenticated' });
        const controller = new AbortController();
        activeController = controller;
        await reloadReaderContent(controller.signal);
        return !controller.signal.aborted;
      } catch (error) {
        authRecoveryError = errorMessage(error, t('auth.recoveryFailed'));
        return false;
      } finally {
        authRecoveryPending = false;
      }
    })();
    authRecoveryPromise = operation;
    try {
      return await operation;
    } finally {
      if (authRecoveryPromise === operation) authRecoveryPromise = null;
    }
  }

  async function applyAiCategory(current: MailMessage, category: import('$lib/domain/mail').MailInboxCategory) {
    if (pending || current.inboxCategoryOverride || current.archivedAt) throw new Error('Category unavailable');
    const scope = readWorkspaceUrl(new URL(data.backHref, window.location.origin));
    const changed = await setInboxCategory([current.id], category, { section: 'inbox', identityFilter: scope.identityFilter, category: 'all' }, true);
    await refreshMessageFromWorkspace();
    sync?.publish({ type: 'mailbox-refresh', id: current.id });
    if (!changed.summaries.some((item) => item.id === current.id && item.inboxCategoryOverride === category)) throw new Error('Category changed');
  }

  async function returnToWorkspace(action?: 'reply' | 'forward') {
    const target = new URL(data.backHref, window.location.origin);
    if (action) {
      if (target.searchParams.get('folder') === 'settings' && target.searchParams.get('tab') === 'blocked') {
        target.searchParams.set('folder', 'inbox');
        target.searchParams.delete('tab');
        target.searchParams.delete('quarantineCursor');
        target.searchParams.delete('quarantinePage');
        target.searchParams.delete('quarantineDirection');
      }
      target.searchParams.set('compose', action);
    }
    const finish = beginReaderReturn({ href: target.href, account: data.profile.email, id: data.message.id });
    try { await goto(target); } finally { finish(); }
  }

  onMount(() => {
    mounted = true;
    const controller = new AbortController();
    activeController = controller;
    authSessionSync = createAuthSessionChannel((message) => {
      if (message.type === 'expired') markClientAuthExpired('other-tab');
      else if (authExpired) void recoverExpiredSession();
    });
    const handleAuthExpired = (event: Event) => {
      const source = (event as CustomEvent<{ source?: AuthExpirySource }>).detail?.source;
      enterAuthExpired(source ?? 'worker-session');
    };
    window.addEventListener(AUTH_EXPIRED_EVENT, handleAuthExpired);
    const refreshDeliveryOnFocus = () => {
      if (!deliveryDetailPending && Date.now() - deliveryDetailCheckedAt >= 30_000) void reloadDeliveryDetail();
    };
    window.addEventListener('focus', refreshDeliveryOnFocus);
    if (isClientAuthExpired()) enterAuthExpired('worker-session');
    else {
      authSessionSync.publish({ type: 'authenticated' });
      // This server-validated standalone document is an explicit opening.
      readActivation.open({ id: data.message.id, source: data.message.source, folder: data.message.folder,
        generation: readGeneration, scope: readerScope() });
      const visit = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
      if (visit?.type === 'reload' || visit?.type === 'back_forward') readActivation.suppress(data.message.id);
      readActivationRevision++;
    }
    const syncReadVisibility = () => { readDocumentVisible = document.visibilityState === 'visible'; };
    syncReadVisibility();
    document.addEventListener('visibilitychange', syncReadVisibility);

    sync = createWorkspaceSync((event) => {
      if (event.type === 'session-ended') {
        window.location.assign(data.backHref);
        return;
      }
      if (event.type === 'delivery-attention-changed') {
        if (!event.id || event.id === message.id) void reloadDeliveryDetail();
        return;
      }
      if (event.type === 'mail-identity-options-changed' || event.type === 'blocked-senders-changed') return;
      const unscopedDeliveryRefresh = event.type === 'mailbox-refresh' && event.delivery && !event.id && message.folder === 'sent';
      if ((event.id === message.id || unscopedDeliveryRefresh) && !authExpired) {
        if (event.id) readActivation.suppress(event.id);
        void refreshMessageFromWorkspace();
        if (event.delivery) void reloadDeliveryDetail();
      }
    });

    // A release may have happened after server rendering but before the sync listener was attached.
    if (!authExpired && message.quarantinedAt) void refreshMessageFromWorkspace();

    if (authExpired) {
      // Keep server-rendered metadata visible while the user reauthenticates.
    } else if (message.source === 'inbound') {
      inboundDetailPending = true;
      void fetchInboundDetail(message.id, controller.signal)
        .then((result) => {
          if (!controller.signal.aborted) inboundDetail = result.detail;
        })
        .catch((error) => {
          if (!controller.signal.aborted) inboundDetailError = errorMessage(error, t('mail.bodyLoadFailed'));
        })
        .finally(() => {
          if (!controller.signal.aborted) inboundDetailPending = false;
        });
    } else {
      workspaceBodyPending = true;
      void fetchMessageBody(message, controller.signal)
        .then((result) => {
          if (controller.signal.aborted) return;
          workspaceBody = result.body;
          workspaceAttachments = result.attachments;
        })
        .catch((error) => {
          if (!controller.signal.aborted) workspaceBodyError = errorMessage(error, t('mail.bodyLoadFailed'));
        })
        .finally(() => {
          if (!controller.signal.aborted) workspaceBodyPending = false;
        });

      if (message.folder === 'sent') void reloadDeliveryDetail();
    }

    return () => {
      activeController?.abort();
      deliveryRequest.cancel();
      mounted = false;
      flagController.reset();
      readActivation.reset();
      activeController = null;
      window.removeEventListener(AUTH_EXPIRED_EVENT, handleAuthExpired);
      window.removeEventListener('focus', refreshDeliveryOnFocus);
      document.removeEventListener('visibilitychange', syncReadVisibility);
      sync?.close();
      sync = null;
      authSessionSync?.close();
      authSessionSync = null;
    };
  });
</script>

<svelte:head>
  <title>{message.subject || t('mail.noSubject')} · FlareMail</title>
</svelte:head>

<div class="min-h-screen bg-[var(--fm-canvas)] text-[var(--fm-text)]">
  <div class="standalone mx-auto flex min-h-screen w-full max-w-[96rem] flex-col sm:px-6">
    <header class="flex flex-wrap items-center justify-between gap-1 border-b border-[var(--fm-border)] px-2">
      <a class="inline-flex min-h-11 items-center rounded-[var(--radius-md)] px-3 text-sm font-medium text-[var(--fm-primary)] hover:bg-[var(--fm-primary-soft)]" href={data.backHref} onclick={(event) => {
          if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          void returnToWorkspace();
        }}>
        {t('reader.returnWorkspace')}
      </a>
      <span class="sr-only">{t('reader.currentAccount', { email: data.profile.email })}</span>
      <LanguageSwitcher />
    </header>

    {#if authExpired}
      <AuthExpiredNotice
        busy={authRecoveryPending}
        error={authRecoveryError}
        onOpenSignIn={() => openReauthenticationTab()}
        onRetry={recoverExpiredSession}
      />
    {/if}

    <main class="fm-reader-body min-h-0 flex-1">
      {#if mutationError}
        <p class="mb-3 rounded-[var(--radius-md)] border border-[var(--fm-danger)]/35 bg-[var(--fm-danger-soft)] px-3 py-2 text-xs text-[var(--fm-danger)]" role="alert">{mutationError}</p>
      {/if}
      {#if deliveryReplayError}
        <p class="mb-3 rounded-[var(--radius-md)] border border-[var(--fm-danger)]/35 bg-[var(--fm-danger-soft)] px-3 py-2 text-xs text-[var(--fm-danger)]" role="alert">{t('notify.deliveryReplayFailed')}</p>
      {/if}
      <MessageDetail
        sectionTitle={t('reader.standalone')}
        onApplyAiCategory={applyAiCategory}
        {message}
        {inboundDetail}
        {inboundDetailError}
        {inboundDetailPending}
        rawDownloadHref={message.source === 'inbound' ? `/api/workspace/messages/${encodeURIComponent(message.id)}/raw` : null}
        {deliveryDetail}
        {deliveryDetailError}
        {deliveryDetailPending}
        {attentionPending}
        onAttentionAction={changeAttention}
        onReloadDeliveryDetail={refreshDeliveryDetail}
        {workspaceBody}
        {workspaceAttachments}
        {workspaceBodyError}
        {workspaceBodyPending}
        {pending}
        {statusRefreshError}
        onReloadStatus={() => void refreshMessageFromWorkspace()}
        onToggleStar={() => void updateFlags({ starred: !message.starred })}
        onToggleRead={message.folder === 'inbox' ? () => void updateFlags({ read: !message.read }) : undefined}
        onReply={() => returnToWorkspace('reply')}
        onForward={() => returnToWorkspace('forward')}
      />
    </main>
  </div>
</div>

<style>
  .standalone > header { --control-default: 44px; }
  .standalone > header a { min-width: 0; flex: 0 1 auto; }
  .standalone > header :global(select) { max-width: 44vw; }
  @media (min-height: 481px) {
    .standalone { height: 100dvh; min-height: 0; }
  }
</style>
