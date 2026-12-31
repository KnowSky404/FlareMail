<script lang="ts">
  import { getDeliveryRetryEligibility } from '$lib/domain/mail';
  import type { DeliveryAttentionAction, DeliveryDetail, InboundMessageDetail, MailAttachmentSummary, MailMessage, MessageBodyView } from '$lib/domain/mail';
  import { readerReceipt } from '$lib/client/reader-receipt';
  import { activeOverlay } from '$lib/components/ui/overlay';
  import { Avatar, Button, EmptyState, IconButton } from '$lib/components/ui';
  import { Forward, Mail, Reply, ReplyAll } from '@lucide/svelte';
  import AttachmentList from './AttachmentList.svelte';
  import DeliveryTimeline from './DeliveryTimeline.svelte';
  import MessageBody from './MessageBody.svelte';
  import MailAiPanel from './MailAiPanel.svelte';
  import MessageHeader from './MessageHeader.svelte';
  import MessageViewControls from './MessageViewControls.svelte';
  import { formatNumber } from '$lib/i18n';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  let {
    message = null,
    threadMessages = [],
    inboundDetail = null,
    inboundDetailError = '',
    inboundDetailPending = false,
    rawDownloadHref = null,
    deliveryDetail = null,
    deliveryDetailError = '',
    deliveryDetailPending = false,
    attentionPending = false,
    onAttentionAction,
    workspaceBody = null,
    workspaceAttachments = [],
    workspaceBodyError = '',
    workspaceBodyPending = false,
    pending = false,
    readerBlocked = false,
    statusRefreshError = false,
    onReloadStatus,
    onEditDraft,
    onReply,
    onReplyAll,
    onForward,
    onToggleStar,
    onManageLabels,
    onToggleRead,
    onArchive,
    onRemove,
    onRestore,
    onPermanentDelete,
    onReportHtmlIssue,
    onReloadInboundDetail,
    onReloadDeliveryDetail,
    onRetryDelivery,
    onOpenReader,
    onCloseReader,
    standaloneHref = null,
    onSelectThreadMessage,
    onBack,
    showBack = false,
    sectionTitle,
    trashMode = false,
    readerMode = false,
    bodyView = 'text',
    onApplyAiCategory,
    onBodyViewChange
  }: {
    message?: MailMessage | null;
    threadMessages?: MailMessage[];
    inboundDetail?: InboundMessageDetail | null;
    inboundDetailError?: string;
    inboundDetailPending?: boolean;
    rawDownloadHref?: string | null;
    deliveryDetail?: DeliveryDetail | null;
    deliveryDetailError?: string;
    deliveryDetailPending?: boolean;
    attentionPending?: boolean;
    onAttentionAction?: (action: DeliveryAttentionAction, messageId: string) => Promise<boolean>;
    workspaceBody?: string | null;
    workspaceAttachments?: MailAttachmentSummary[];
    workspaceBodyError?: string;
    workspaceBodyPending?: boolean;
    pending?: boolean;
    readerBlocked?: boolean;
    statusRefreshError?: boolean;
    onReloadStatus?: () => void | Promise<void>;
    onEditDraft?: (message: MailMessage) => void | Promise<void>;
    onReply?: (message: MailMessage) => void;
    onReplyAll?: (message: MailMessage) => void;
    onForward?: (message: MailMessage) => void;
    onToggleStar?: (message: MailMessage) => void | Promise<void>;
    onManageLabels?: (message: MailMessage) => void;
    onToggleRead?: (message: MailMessage) => void | Promise<void>;
    onArchive?: (message: MailMessage) => void | Promise<void>;
    onRemove?: (message: MailMessage) => void | Promise<void>;
    onRestore?: (message: MailMessage) => void | Promise<void>;
    onPermanentDelete?: (message: MailMessage) => void | Promise<void>;
    onReportHtmlIssue?: (message: MailMessage) => void;
    onReloadInboundDetail?: (message: MailMessage) => void | Promise<void>;
    onReloadDeliveryDetail?: (message: MailMessage) => void | Promise<void>;
    onRetryDelivery?: (message: MailMessage) => void | Promise<void>;
    onOpenReader?: (message: MailMessage) => void;
    onCloseReader?: () => void;
    standaloneHref?: string | null;
    onSelectThreadMessage?: (message: MailMessage) => void | Promise<void>;
    onBack?: () => void;
    showBack?: boolean;
    sectionTitle?: string;
    trashMode?: boolean;
    readerMode?: boolean;
    bodyView?: MessageBodyView;
    onApplyAiCategory?: (message: MailMessage, category: import('$lib/domain/mail').MailInboxCategory) => Promise<void>;
    onBodyViewChange?: (view: MessageBodyView) => void;
  } = $props();

  const i18n = useLocale();
  const { t } = i18n;

  // Preserve an already mounted analysis tab across metadata checks. Never
  // mount a new one, or leave a nested consent dialog active, while blocked.
  let analysisId = $state<string>();
  $effect(() => {
    if (!readerBlocked) analysisId = message?.id;
    else if ($activeOverlay && !$activeOverlay.panel.hasAttribute('data-reader-dialog')) analysisId = undefined;
  });

  let replyHeight = $state(0);
  let localBodyView = $state<MessageBodyView>('text');
  const localMessageId = $derived(message?.id);
  $effect(() => {
    localMessageId;
    localBodyView = 'text';
  });
  const activeBodyView = $derived(onBodyViewChange ? bodyView : localBodyView);
  const changeBodyView = (view: MessageBodyView) => onBodyViewChange ? onBodyViewChange(view) : (localBodyView = view);

  const visibleBody = $derived(
    message
      ? message.source === 'inbound'
        ? inboundDetail?.body ?? message.body
        : workspaceBody ?? message.body
      : ''
  );
  const hasHtml = $derived(Boolean(inboundDetail?.hasHtml));
  const threadCount = $derived(threadMessages.length);
  const formattedThreadCount = $derived(formatNumber(threadCount, i18n.locale));
  const isInbound = $derived(message?.source === 'inbound');
  const isSent = $derived(message?.folder === 'sent');
  const receipt = $derived(readerReceipt(message, deliveryDetail));
  const retryDelivery = $derived.by(() => {
    // A rejected receipt must not authorize retry, even through the summary fallback.
    if (!message || !receipt || (deliveryDetail !== null && !receipt.detail)) return undefined;
    const detail = receipt.detail;
    const status = detail?.status ?? message.deliveryStatus;
    if (!status) return undefined;
    const eligibility = getDeliveryRetryEligibility({
      status,
      lastEvent: detail?.lastEvent ?? message.deliveryLastEvent,
      resultKind: detail?.resultKind ?? message.deliveryResultKind,
      idempotencyKey: message.deliveryIdempotencyKey,
      attemptStartedAt: message.deliveryAttemptStartedAt
    });
    return eligibility.eligible ? onRetryDelivery : undefined;
  });

  const folderLabel = (folder: MailMessage['folder']) => {
    if (folder === 'inbox') return t('shell.inbox');
    if (folder === 'sent') return t('shell.sent');
    return t('shell.drafts');
  };
</script>

<div class:fm-reader-body={readerMode} class="fm-detail-shell flex h-full min-h-0 min-w-0 flex-col bg-[var(--fm-surface)]">
  {#if readerBlocked}
    <div class="flex flex-wrap items-center gap-3 p-4">
      <Button variant="secondary" onclick={onCloseReader ?? onBack}>{t(onCloseReader ? 'reader.close' : 'mail.backToList')}</Button>
      <h1 class="min-w-0 flex-1 truncate text-sm" tabindex="-1">{message?.subject}</h1>
      {#if !statusRefreshError}<span role="status">{t('common.loading')}</span>{/if}
    </div>
  {:else}
  <MessageHeader
    {message}
    {inboundDetail}
    {rawDownloadHref}
    {pending}
    {inboundDetailPending}
    {deliveryDetailPending}
    {receipt}
    {showBack}
    {sectionTitle}
    {onBack}
    {onEditDraft}
    {onToggleStar}
    {onManageLabels}
    {onToggleRead}
    onArchive={message?.quarantinedAt ? undefined : onArchive}
    {onRemove}
    {onRestore}
    {onPermanentDelete}
    {trashMode}
    {onReloadInboundDetail}
    {onReloadDeliveryDetail}
    onRetryDelivery={retryDelivery}
    {onOpenReader}
    {onCloseReader}
    {standaloneHref}
  >
    {#snippet bodyControls()}
      {#if message && hasHtml}
        {#key message.id}
          <MessageViewControls messageId={message.id} view={activeBodyView} onViewChange={changeBodyView} onReportIssue={() => message && onReportHtmlIssue?.(message)} />
        {/key}
      {/if}
    {/snippet}
  </MessageHeader>
  {#if message?.quarantinedAt}<p class="mx-4 mt-3 text-xs text-[var(--fm-text-muted)]">{t('blocked.releaseToReply')}</p>{/if}
  {/if}
  {#if statusRefreshError}
    <div class="mx-4 mt-3 flex items-center gap-2 text-xs text-[var(--fm-danger)]" role="alert">
      <span>{t('mail.statusRefreshFailed')}</span>
      {#if onReloadStatus}<Button variant="secondary" size="sm" disabled={pending} onclick={() => onReloadStatus?.()}>{t('mail.retry')}</Button>{/if}
    </div>
  {/if}

  {#if message}
    <div hidden={readerBlocked} inert={readerBlocked} style:--reply-height={replyHeight ? `${replyHeight}px` : undefined} class="fm-detail-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain">
      <article class="message-content mx-auto min-w-0 w-full" aria-label={t('mail.bodyDetail')}>
        {#if inboundDetailError || deliveryDetailError || workspaceBodyError}
          <div class="mb-5 grid gap-2" aria-live="polite">
            {#if inboundDetailError}<p class="rounded-[var(--radius-md)] border border-[var(--fm-danger)]/35 bg-[var(--fm-danger-soft)] px-3 py-2 text-xs text-[var(--fm-danger)]" role="alert">{t('mail.bodyLoadError', { error: inboundDetailError })}</p>{/if}
            {#if workspaceBodyError}<p class="rounded-[var(--radius-md)] border border-[var(--fm-danger)]/35 bg-[var(--fm-danger-soft)] px-3 py-2 text-xs text-[var(--fm-danger)]" role="alert">{t('mail.bodyLoadError', { error: workspaceBodyError })}</p>{/if}
            {#if deliveryDetailError}<p class="rounded-[var(--radius-md)] border border-[var(--fm-danger)]/35 bg-[var(--fm-danger-soft)] px-3 py-2 text-xs text-[var(--fm-danger)]" role="alert">{t('mail.deliveryLoadError', { error: deliveryDetailError })}</p>{/if}
          </div>
        {/if}

        {#if message.folder === 'inbox' && !message.quarantinedAt && !trashMode && (!readerBlocked || analysisId === message.id)}
          {#key message.id}<MailAiPanel {message} onApplyCategory={onApplyAiCategory} />{/key}
        {/if}
        {#if !readerBlocked}
        {#key message.id}
          <MessageBody
            body={visibleBody}
            loading={(isInbound && inboundDetailPending && !inboundDetail) || (!isInbound && workspaceBodyPending && workspaceBody === null)}
            hasHtml={hasHtml}
            messageId={message.id}
            view={activeBodyView}
          />
        {/key}

        {#if isInbound && (inboundDetailPending || inboundDetailError || (inboundDetail?.attachments.length ?? 0) > 0)}
          <div class="mt-6">
            <AttachmentList {message} attachments={inboundDetail?.attachments ?? []} loading={inboundDetailPending} error={inboundDetailError} />
          </div>
        {/if}

        {#if isSent && workspaceAttachments.length > 0}
          <div class="mt-6">
            <AttachmentList {message} attachments={workspaceAttachments} loading={workspaceBodyPending} error={workspaceBodyError} />
          </div>
        {/if}

        {#if isSent && !trashMode}
          <div class="mt-6">
            <DeliveryTimeline {message} {receipt} loading={deliveryDetailPending} error={deliveryDetailError} {pending} {attentionPending} {onAttentionAction} onReload={onReloadDeliveryDetail} onRetry={retryDelivery} />
          </div>
        {/if}

        {#if threadCount > 1}
          <section class="mt-6 border-t border-[var(--fm-border)] pt-5" aria-labelledby="thread-title">
            <h2 id="thread-title" class="text-sm font-semibold text-[var(--fm-text)]">{t('mail.thread')} <span class="font-normal text-[var(--fm-text-muted)]">({formattedThreadCount})</span></h2>
            <ol class="mt-3 grid gap-1">
              {#each threadMessages as threadMessage (threadMessage.id)}
                <li>
                  <button class="fm-touch-target flex min-h-14 w-full items-center gap-3 rounded-[var(--radius-md)] border border-transparent px-3 py-2 text-left hover:bg-[var(--fm-surface-hover)]" class:bg-[var(--fm-surface-selected)]={threadMessage.id === message.id} type="button" onclick={() => onSelectThreadMessage?.(threadMessage)} aria-current={threadMessage.id === message.id ? 'true' : undefined}>
                    <Avatar name={threadMessage.fromName || threadMessage.fromEmail || '?'} size="sm" tone="sender" />
                    <span class="min-w-0 flex-1"><span class="block truncate text-xs font-medium text-[var(--fm-text)]">{threadMessage.preview || threadMessage.subject || t('mail.noSubject')}</span><span class="mt-0.5 block text-[11px] text-[var(--fm-text-muted)]">{folderLabel(threadMessage.folder)}</span></span>
                    <time class="shrink-0 text-[11px] text-[var(--fm-text-muted)]" datetime={threadMessage.sentAt}>{new Intl.DateTimeFormat(i18n.locale, { month: 'short', day: 'numeric' }).format(new Date(threadMessage.sentAt))}</time>
                  </button>
                </li>
              {/each}
            </ol>
          </section>
        {/if}
        {/if}
      </article>
      {#if !readerBlocked && !trashMode && !message.quarantinedAt && message.folder !== 'drafts' && (onReply || onReplyAll || onForward)}
        <nav bind:offsetHeight={replyHeight} class="message-reply-actions" aria-label={t('mail.actions')}>
          <div class="reply-dock">
            {#if onReply}<Button variant="outline" class="reply-command" disabled={pending} onclick={() => message && onReply?.(message)}><Reply class="size-4" aria-hidden="true" />{t('mail.reply')}</Button>{/if}
            {#if onReplyAll}<Button variant="outline" class="reply-command" disabled={pending} onclick={() => message && onReplyAll?.(message)}><ReplyAll class="size-4" aria-hidden="true" />{t('mail.replyAll')}</Button>{/if}
            {#if onForward}<Button variant="outline" class="reply-command" disabled={pending} onclick={() => message && onForward?.(message)}><Forward class="size-4" aria-hidden="true" />{t('mail.forward')}</Button>{/if}
            {#if onToggleRead}
              <IconButton ariaLabel={message.read ? t('mail.markUnread') : t('mail.markRead')} size="sm" containerClass="sm:!hidden" onclick={() => message && onToggleRead?.(message)} disabled={pending}>
                <Mail class="size-4" aria-hidden="true" />
              </IconButton>
            {/if}
          </div>
        </nav>
      {/if}
    </div>
  {:else}
    <div class="min-h-0 flex-1 overflow-y-auto">
      <EmptyState title={t('mail.selectToRead')} description={t('mail.selectFromList')} class="h-full" />
    </div>
  {/if}
</div>

<style>
  .fm-detail-shell {
    container: reader / inline-size;
    overflow-y: auto;
    overscroll-behavior: contain;
  }
  /* On a large screen align the sender, message and reply controls on the
     same reading column. Keep the toolbar reachable at the panel edges. */
  .fm-detail-shell > :global(*) { --reader-gutter: max(32px, (100cqi - 48rem) / 2); }
  @container reader (max-width: 767px) {
    .fm-detail-shell > :global(*) { --reader-gutter: 24px; }
  }
  @container reader (max-width: 640px) {
    .fm-detail-shell > :global(*) { --reader-gutter: 16px; }
  }

  .message-content { padding: 12px var(--reader-gutter) 24px; }
  .message-content:has(> :global(.ai-panel.compact:first-child)) { padding-top: 4px; }

  .message-reply-actions { padding: 0 var(--reader-gutter) 24px; }
  .reply-dock { display: flex; flex-wrap: wrap; gap: var(--space-2); }
  .reply-dock :global(.reply-command) {
    padding-inline: 16px;
    border-color: var(--fm-control-edge);
  }
  .reply-dock :global(.reply-command:hover:not(:disabled)) {
    color: var(--fm-primary);
    background: var(--fm-primary-soft);
    border-color: var(--fm-primary);
  }
  @container reader (max-width: 639px) {
    .fm-detail-scroll:not([hidden]) { display: flex; flex-direction: column; }
    /* The bar includes the safe area and may wrap at larger font sizes. */
    .fm-detail-scroll:has(> .message-reply-actions) {
      scroll-padding-bottom: calc(var(--reply-height, 64px) + 8px);
    }
    .message-content { flex: none; }
    .message-reply-actions {
      position: sticky;
      bottom: 0;
      margin-top: auto;
      padding: 8px 12px calc(12px + env(safe-area-inset-bottom));
      pointer-events: none;
    }
    .reply-dock {
      align-items: center;
      gap: 2px;
      max-width: 28rem;
      margin-inline: auto;
      padding: 4px 6px;
      border: 1px solid var(--fm-border);
      border-radius: 24px;
      background: var(--fm-surface);
      box-shadow: var(--fm-shadow-menu);
      pointer-events: auto;
    }
    .reply-dock :global(button) { border-radius: 20px; }
    .reply-dock :global(.reply-command) {
      position: relative;
      min-height: 44px;
      flex: 1 1 auto;
      gap: 6px;
      padding-inline: 4px;
      background: transparent;
      color: var(--fm-primary);
      border: none;
      font-weight: 600;
    }
    .reply-dock :global(.reply-command:not(:last-child))::after {
      position: absolute;
      right: -1px;
      width: 1px;
      height: 20px;
      background: var(--fm-border);
      content: '';
    }
    @media (prefers-reduced-transparency: no-preference) and (prefers-contrast: no-preference) {
      @supports (backdrop-filter: blur(16px)) {
        .reply-dock {
          background: color-mix(in srgb, var(--fm-surface) 92%, transparent);
          backdrop-filter: blur(16px);
        }
      }
    }
  }
  @container reader (max-width: 359px) {
    .message-reply-actions { padding-inline: 8px; }
    .reply-dock :global(.reply-command) { flex-direction: column; gap: 0; font-size: 0.8125rem; }
  }
  .fm-reader-body :global(.message-html-frame) {
    min-height: clamp(22rem, 72dvh, 64rem);
  }

  .fm-detail-scroll {
    min-width: 0;
    min-height: 9rem;
    overflow-x: clip;
  }

  /* Let the header and actions scroll away when they fill the reading pane. */
  @media (max-height: 480px) {
    .fm-detail-shell > :global(*) { flex: none; }
    .fm-detail-scroll { overflow-y: visible; min-height: 0; }
    .message-reply-actions { position: static; }
  }
</style>
