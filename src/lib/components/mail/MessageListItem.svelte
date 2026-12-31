<script module lang="ts">
  import type { Locale } from '$lib/i18n';

  const rowDateFormats = new Map<Locale, { time: Intl.DateTimeFormat; day: Intl.DateTimeFormat }>();

  function formatRowDate(value: string | undefined, locale: Locale) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.valueOf())) return '';
    let formats = rowDateFormats.get(locale);
    if (!formats) {
      formats = {
        time: new Intl.DateTimeFormat(locale, { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', hour12: false }),
        day: new Intl.DateTimeFormat(locale, { timeZone: 'UTC', month: 'numeric', day: 'numeric' })
      };
      rowDateFormats.set(locale, formats);
    }
    // Convert local calendar fields at render time so the cached formatters never retain the old system zone.
    const localTime = new Date(0);
    localTime.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate());
    localTime.setUTCHours(date.getHours(), date.getMinutes());
    return (date.toDateString() === new Date().toDateString() ? formats.time : formats.day).format(localTime);
  }
</script>

<script lang="ts">
  import {
    Archive,
    Inbox,
    Mail,
    MailOpen,
    Trash2,
    AlertCircle,
    Ban,
    CheckCircle2,
    Clock3,
    FileText,
    Paperclip,
    Star,
    XCircle
  } from '@lucide/svelte';
  import { Avatar, IconButton, StatusBadge } from '$lib/components/ui';
  import { formatNumber, translateCount } from '$lib/i18n';
  import type { MailboxSection, MailMessage, MailThread } from '$lib/domain/mail';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  type AppSection = MailboxSection | 'trash' | 'profile';

  let {
    fullWidth = false,
    pending = false,
    onArchive,
    onToggleRead,
    onRemove,
    activeSection,
    message = null,
    thread = null,
    selected = false,
    onSelect,
    onToggleStar,
    selectable = false,
    selectedForBulk = false,
    onToggleSelect
  }: {
    fullWidth?: boolean;
    pending?: boolean;
    onArchive?: (message: MailMessage) => void | Promise<void>;
    onToggleRead?: (message: MailMessage) => void | Promise<void>;
    onRemove?: (message: MailMessage) => void | Promise<void>;
    activeSection: AppSection;
    message?: MailMessage | null;
    thread?: MailThread | null;
    selected?: boolean;
    onSelect?: (message: MailMessage, thread?: MailThread) => void | Promise<void>;
    onToggleStar?: (message: MailMessage, event?: MouseEvent) => void | Promise<void>;
    selectable?: boolean;
    selectedForBulk?: boolean;
    onToggleSelect?: (message: MailMessage) => void;
  } = $props();

  const i18n = useLocale();
  const { t } = i18n;

  const itemMessage = $derived(thread?.sectionLatestMessage ?? thread?.latestMessage ?? message);
  const isDraft = $derived(itemMessage?.folder === 'drafts');
  const isUnread = $derived(Boolean(thread ? thread.unreadCount > 0 : itemMessage && !itemMessage.read));
  const isStarred = $derived(Boolean(itemMessage?.starred));
  const itemSubject = $derived(thread?.subject || itemMessage?.subject || t('mail.noSubject'));
  const itemPreview = $derived(itemMessage?.searchSnippet || thread?.preview || itemMessage?.preview || '');
  const rowDate = $derived(thread?.sentAt || itemMessage?.sentAt);
  const userLabels = $derived(itemMessage?.userLabels ?? []);
  const itemCount = $derived(thread?.messageCount ?? 1);
  const formattedItemCount = $derived(formatNumber(itemCount, i18n.locale));

  const hitFieldLabels = $derived({
    all: t('mail.fullText'), from: t('mail.from'), to: t('mail.to'), cc: t('mail.cc'), subject: t('mail.subject'), label: t('mail.label'),
    state: t('mail.state'), attachment: t('mail.attachments'), date: t('mail.date'), status: t('mail.delivery')
  } as const);

  function highlightedParts(value: string) {
    const open = String.fromCharCode(57344);
    const close = String.fromCharCode(57345);
    const parts: Array<{ text: string; highlighted: boolean }> = [];
    let highlighted = false;
    for (const segment of value.split(new RegExp(`(${open}|${close})`, 'u'))) {
      if (segment === open) highlighted = true;
      else if (segment === close) highlighted = false;
      else if (segment) parts.push({ text: segment, highlighted });
    }
    return parts;
  }

  const counterpart = $derived.by(() => {
    const name = thread?.counterpartLabel ||
      (isDraft || itemMessage?.folder === 'sent'
        ? itemMessage?.toName || itemMessage?.toEmail || t('mail.recipientMissing')
        : itemMessage?.fromName || itemMessage?.fromEmail || t('mail.unknownSender'));
    return thread && thread.counterpartyCount > 1
      ? translateCount(i18n.locale, 'mail.threadCounterpart', thread.counterpartyCount - 1, { name })
      : name;
  });
  const counterpartEmail = $derived(thread?.counterpartEmail ||
    (isDraft || itemMessage?.folder === 'sent' ? itemMessage?.toEmail : itemMessage?.fromEmail) || '');
  const starredSourceLabel = $derived(itemMessage?.folder === 'drafts' ? t('shell.drafts')
    : itemMessage?.folder === 'sent' ? t('shell.sent')
    : itemMessage?.archivedAt ? t('shell.archive') : t('shell.inbox'));

  const formatDelivery = (status?: MailMessage['deliveryStatus'] | null) => {
    const labels: Record<string, string> = {
      queued: t('mail.statusQueued'),
      submitting: t('mail.statusSubmitting'),
      submitted: t('mail.statusSubmittedShort'),
      sent: t('mail.statusSent'),
      delivered: t('mail.statusDelivered'),
      delayed: t('mail.statusDelayed'),
      bounced: t('mail.statusBounced'),
      failed: t('mail.statusFailed'),
      complained: t('mail.statusComplained'),
      suppressed: t('mail.statusSuppressed'),
      draft: t('mail.statusDraft')
    };
    return status ? labels[status] || status : '';
  };
  const accessibleState = $derived([
    selected ? t('mail.listSelected') : '',
    isUnread ? t('mail.unread') : '',
    isStarred ? t('mail.starred') : ''
  ].filter(Boolean).join(', '));
  const accessibleDetails = $derived([
    counterpartEmail,
    userLabels.length ? `${t('mail.label')}: ${userLabels.map((label) => label.name).join(', ')}` : '',
    itemMessage?.hasAttachments || itemMessage?.labels.includes('attachment') ? t('mail.hasAttachment') : '',
    activeSection === 'sent' && itemMessage?.deliveryStatus
      ? `${t('mail.delivery')}: ${formatDelivery(itemMessage.deliveryStatus)}`
      : ''
  ].filter(Boolean).join(', '));

  const deliveryIcon = (status?: MailMessage['deliveryStatus'] | null) => {
    if (status === 'delivered' || status === 'sent') return CheckCircle2;
    if (status === 'failed' || status === 'bounced' || status === 'complained') return XCircle;
    if (status === 'suppressed') return Ban;
    if (status === 'queued' || status === 'submitting' || status === 'submitted' || status === 'delayed') return Clock3;
    return AlertCircle;
  };

  const handleSelect = () => {
    if (itemMessage) void onSelect?.(itemMessage, thread || undefined);
  };

  const handleStar = (event: MouseEvent) => {
    event.stopPropagation();
    if (itemMessage) void onToggleStar?.(itemMessage, event);
  };
</script>

{#if itemMessage}
  <article
    class="mail-list-item relative flex items-center border-b border-[var(--fm-border)] bg-[var(--fm-surface)] text-left transition-colors hover:bg-[var(--fm-surface-hover)]"
    class:fm-selected={selected}
    class:bulk-selected={selectedForBulk}
    class:wide-row={fullWidth}
    class:unread-row={isUnread}
    role="listitem"
  >
    {#if selectable}
      <label class="row-select fm-touch-target grid min-h-8 min-w-8 cursor-pointer shrink-0 place-items-center">
        <span class="sr-only">{t('mail.select', { subject: itemSubject })}</span>
        <input
          class="fm-mail-check"
          type="checkbox"
          disabled={pending}
          checked={selectedForBulk}
          aria-label={t('mail.select', { subject: itemSubject })}
          onclick={(event) => event.stopPropagation()}
          onchange={() => itemMessage && onToggleSelect?.(itemMessage)}
        />
      </label>
    {/if}
    <button
      type="button"
      class="mail-list-item-button flex min-w-0 flex-1 items-center gap-2 self-stretch px-2 text-left active:bg-[var(--fm-surface-pressed)]"
      aria-current={selected ? 'true' : undefined}
      onkeydown={(event) => {
        if (event.key === 'Enter' && (event.repeat || event.isComposing || event.keyCode === 229)) event.preventDefault();
      }}
      onclick={handleSelect}
    >
      {#if accessibleState}<span class="sr-only">{accessibleState}, </span>{/if}
      <span class="unread-dot grid size-2 shrink-0 place-items-center" aria-hidden="true">
        {#if isUnread}<span class="size-2 rounded-full bg-[var(--fm-primary)]"></span>{/if}
      </span>
      <span class="row-avatar">
        {#if isDraft}
          <Avatar name={counterpart}><FileText class="size-4" aria-hidden="true" /></Avatar>
        {:else}
          <Avatar name={counterpart} tone="sender" />
        {/if}
      </span>
      <span class="row-content min-w-0 flex-1">
        <span class="row-sender-line flex min-w-0 items-center gap-2">
          <span class="row-sender min-w-0 flex-1 truncate font-semibold" title={counterpartEmail || counterpart}>{counterpart}</span>
          <span class="row-meta flex shrink-0 items-center justify-end gap-1 text-xs font-medium tabular-nums text-[var(--fm-text-muted)]">
            {#if itemMessage.hasAttachments || itemMessage.labels.includes('attachment')}
              <Paperclip class="size-3.5 shrink-0" aria-hidden="true" />
            {/if}
            <time datetime={rowDate}>{formatRowDate(rowDate, i18n.locale)}</time>
          </span>
        </span>
        <span class="row-subject flex min-w-0 items-center gap-1 text-sm font-medium">
          <span class="truncate" title={itemSubject}>{itemSubject}</span>
          {#if itemCount > 1}<span class="shrink-0 text-xs font-medium text-[var(--fm-text-muted)]">({formattedItemCount})</span>{/if}
        </span>
        <span class="row-preview flex min-w-0 items-center gap-1 text-[var(--fm-text-muted)]">
          {#if !fullWidth && activeSection === 'sent' && itemMessage.deliveryStatus}
            {@const DeliveryIcon = deliveryIcon(itemMessage.deliveryStatus)}
            <span class="inline-flex min-w-0 items-center gap-1 text-xs font-medium text-[var(--fm-text-secondary)]" aria-hidden="true" title={formatDelivery(itemMessage.deliveryStatus)}>
              <DeliveryIcon class="size-3.5 shrink-0" />
              <span class="truncate">{formatDelivery(itemMessage.deliveryStatus)}</span>
            </span>
          {/if}
          {#if activeSection === 'starred' || activeSection === 'label'}<span class="shrink-0 rounded bg-[var(--fm-surface-subtle)] px-1.5 text-xs font-medium text-[var(--fm-text-secondary)]">{starredSourceLabel}</span>{/if}
          {#if isDraft && activeSection !== 'starred' && activeSection !== 'label'}<span class="shrink-0 font-medium text-[var(--fm-brand-orange-strong)]">{t('mail.draft')}</span>{/if}
          {#if activeSection !== 'label' && userLabels.length}
            <span class="max-w-[40%] truncate rounded bg-[var(--fm-primary-soft)] px-1.5 text-xs font-medium text-[var(--fm-primary)]" title={userLabels[0].name}>{userLabels[0].name}</span>
            {#if userLabels.length > 1}<span class="shrink-0 text-xs font-medium text-[var(--fm-text-muted)]" title={userLabels.slice(1).map((label) => label.name).join(', ')}>+{userLabels.length - 1}</span>{/if}
          {/if}
          {#if itemMessage.searchHitFields?.length}
            <span class="min-w-0 max-w-[50%] truncate rounded bg-[var(--fm-primary-soft)] px-1 text-xs font-medium text-[var(--fm-primary)]">
              {itemMessage.searchHitFields.map((field) => hitFieldLabels[field]).join(' · ')}
            </span>
          {/if}
          <span class="min-w-0 flex-1 truncate">
            {#if isDraft && !itemMessage.toEmail}
              {t('mail.noRecipient')}
            {:else if itemPreview}
              {#each highlightedParts(itemPreview) as part}
                {#if part.highlighted}<mark class="rounded bg-[var(--fm-warning-soft)] px-0.5 text-inherit">{part.text}</mark>{:else}{part.text}{/if}
              {/each}
            {:else}
              {t('mail.noPreview')}
            {/if}
          </span>
        </span>
      </span>
      {#if fullWidth && activeSection === 'sent' && itemMessage.deliveryStatus}
        <span class="inline-flex shrink-0" aria-hidden="true"><StatusBadge status={formatDelivery(itemMessage.deliveryStatus)} /></span>
      {/if}
      {#if accessibleDetails}<span class="sr-only">, {accessibleDetails}</span>{/if}
    </button>
    {#if activeSection !== 'trash'}
      <span class="row-star inline-flex shrink-0">
      <IconButton
        ariaLabel={isStarred ? t('mail.unstar') : t('mail.star')}
        title={isStarred ? t('mail.unstar') : t('mail.star')}
        ariaPressed={isStarred}
        size="sm"
        tooltipSide="top"
        class="shrink-0 text-[var(--fm-text-muted)] hover:text-[var(--fm-brand-orange-strong)]"
        disabled={pending}
        onclick={handleStar}
      >
        <Star class={`size-[17px] ${isStarred ? 'fill-[var(--fm-brand-orange)]' : ''}`} color={isStarred ? 'var(--fm-brand-orange-strong)' : 'currentColor'} aria-hidden="true" />
      </IconButton>
      </span>
    {/if}
    {#if activeSection !== 'trash' && (fullWidth || isDraft) && (onRemove || onArchive || onToggleRead)}
      <div class="row-actions" class:draft-actions={isDraft}>
        {#if itemMessage.folder === 'inbox' && onArchive}
          <span class="row-secondary-action"><IconButton ariaLabel={itemMessage.archivedAt ? t('mail.moveToInbox') : t('shell.archive')} title={itemMessage.archivedAt ? t('mail.moveToInbox') : t('shell.archive')} size="sm" tooltipSide="top" disabled={pending} onclick={() => itemMessage && onArchive?.(itemMessage)}>
            {#if itemMessage.archivedAt}<Inbox class="size-4" aria-hidden="true" />{:else}<Archive class="size-4" aria-hidden="true" />{/if}
          </IconButton></span>
        {/if}
        {#if itemMessage.folder === 'inbox' && onToggleRead}
          <span class="row-secondary-action"><IconButton ariaLabel={itemMessage.read ? t('mail.markUnread') : t('mail.markRead')} title={itemMessage.read ? t('mail.markUnread') : t('mail.markRead')} size="sm" tooltipSide="top" disabled={pending} onclick={() => itemMessage && onToggleRead?.(itemMessage)}>
            {#if itemMessage.read}<Mail class="size-4" aria-hidden="true" />{:else}<MailOpen class="size-4" aria-hidden="true" />{/if}
          </IconButton></span>
        {/if}
        {#if onRemove}
          <IconButton ariaLabel={t('mail.moveTrash')} title={t('mail.moveTrash')} size="sm" tooltipSide="top" disabled={pending} onclick={() => itemMessage && onRemove?.(itemMessage)}><Trash2 class="size-4" aria-hidden="true" /></IconButton>
        {/if}
      </div>
    {/if}
  </article>
{:else}
  <div class="mail-list-item min-h-[76px] border-b border-[var(--fm-border)]" aria-hidden="true"></div>
{/if}

<style>
  .mail-list-item {
    padding-inline: 12px 4px;
    border-color: var(--fm-hairline);
  }
  .mail-list-item-button { min-height: calc(var(--row-height) - 1px); }
  .row-sender { font-size: 0.9375rem; font-weight: 550; line-height: 1.4; }
  .row-content { line-height: 1.45; }
  .row-avatar { flex: none; }
  .row-avatar :global(.fm-avatar) { font-size: 0.875rem; }
  .row-meta { font-weight: 450; }
  .row-subject { font-weight: 450; }
  .row-select { border-radius: var(--radius-md); }
  .row-select:hover { background: var(--fm-surface-pressed); }
  .row-select + .mail-list-item-button { padding-left: 4px; }
  .mail-list-item-button:focus-visible { outline-offset: -3px; border-radius: var(--radius-md); }
  .row-preview { font-size: 0.8125rem; line-height: 1.385; }
  .unread-row :is(.row-sender, .row-subject) { font-weight: 650; }
  .mail-list-item:not(.unread-row) .row-sender,
  .unread-row .row-meta { color: var(--fm-text-secondary); }
  .row-actions { display: none; }
  .row-star :global(button:focus-visible), .row-actions :global(button:focus-visible) { outline-offset: -2px; }
  .row-actions.draft-actions, .row-secondary-action { display: inline-flex; }
  .mail-list-item.bulk-selected { background: var(--fm-primary-soft); }
  .mail-list-item.bulk-selected:hover { background: var(--fm-surface-pressed); }
  .mail-list-item.fm-selected {
    background: var(--fm-surface-selected);
    box-shadow: inset 3px 0 var(--fm-primary);
    --fm-text-muted: var(--fm-text-secondary);
  }

  .mail-list-item.wide-row { padding-right: 12px; }
  .wide-row .row-avatar { margin-right: 4px; }
  .wide-row .row-avatar :global(.fm-avatar) { width: 32px; height: 32px; }
  .wide-row .row-actions { display: inline-flex; }
  .wide-row .row-content {
    display: grid;
    grid-template-columns: clamp(7.25rem, 14cqi, 13.5rem) minmax(0, max-content) minmax(0, 1fr) auto;
    align-items: center;
    gap: 12px;
  }
  .wide-row .row-sender-line { display: contents; }
  .wide-row .row-sender { font-size: 0.875rem; }
  .wide-row .row-meta { grid-column: 4; grid-row: 1; font-size: 0.8125rem; }
  .wide-row .row-subject { max-width: min(30cqi, 24rem); }
  .wide-row .row-preview { overflow: hidden; font-size: 0.875rem; }
  .wide-row .row-preview::before { content: '–'; margin-right: 3px; }
  @media (hover: hover) and (pointer: fine) and (not (any-pointer: coarse)) {
    /* Share the trailing slot with the date. Keep the star and all click
       targets fixed when the pointer crosses into a different row. */
    .wide-row .row-actions:not(.draft-actions) { min-width: 96px; justify-content: flex-end; }
    .wide-row:not(:hover, :focus-within) .row-actions:not(.draft-actions) {
      opacity: 0;
      pointer-events: none;
    }
    .wide-row:not(:hover, :focus-within):has(.row-actions:not(.draft-actions)) .row-meta {
      position: absolute;
      right: 20px;
      pointer-events: none;
    }
    :global([data-density='compact']) .wide-row .row-avatar { display: none; }
  }
  @media (max-width: 767px) {
    .row-select + .mail-list-item-button { padding-inline: 0 4px; column-gap: 6px; }
    .row-avatar :global(.fm-avatar) { width: 28px; height: 28px; font-size: 0.8125rem; }
  }
  @media (forced-colors: active) {
    .fm-selected { border-inline-start: 3px solid Highlight; }
    .unread-dot span { background: CanvasText; }
  }
</style>
