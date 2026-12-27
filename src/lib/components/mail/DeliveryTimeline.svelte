<script lang="ts">
  import { CircleAlert, CircleCheck, Clock3, Eye, MousePointerClick, RefreshCw, Send, Circle } from '@lucide/svelte';
  import type { DeliveryAttentionAction, DeliveryEvent, MailMessage } from '$lib/domain/mail';
  import type { ReaderReceipt } from '$lib/client/reader-receipt';
  import { attentionKindLabel, attentionStateLabel } from '$lib/client/delivery-attention-labels';
  import { Button, StatusBadge } from '$lib/components/ui';
  import { translateCount } from '$lib/i18n';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  let {
    message = null,
    receipt,
    loading = false,
    error = '',
    pending = false,
    attentionPending = false,
    onAttentionAction,
    onReload,
    onRetry
  }: {
    message?: MailMessage | null;
    receipt: ReaderReceipt;
    loading?: boolean;
    error?: string;
    pending?: boolean;
    attentionPending?: boolean;
    onAttentionAction?: (action: DeliveryAttentionAction, messageId: string) => Promise<boolean>;
    onReload?: (message: MailMessage) => void | Promise<void>;
    onRetry?: (message: MailMessage) => void | Promise<void>;
  } = $props();

  const i18n = useLocale();
  const { t } = i18n;
  let heading: HTMLHeadingElement | undefined = $state();

  const deliveryDetail = $derived(receipt?.detail);
  const eventLabels = $derived<Record<string, string>>({
    submission: t('mail.eventSubmissionAttempt'),
    'email.sent': t('mail.eventSent'),
    'email.delivered': t('mail.eventDelivered'),
    'email.delivery_delayed': t('mail.eventDelayed'),
    'email.bounced': t('mail.eventBounced'),
    'email.failed': t('mail.eventFailed'),
    'email.complained': t('mail.eventComplained'),
    'email.suppressed': t('mail.eventSuppressed'),
    'email.opened': t('mail.eventOpened'),
    'email.clicked': t('mail.eventClicked')
  });

  const dateFormat = $derived(new Intl.DateTimeFormat(i18n.locale, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short'
  }));

  const iconForEvent = (event: DeliveryEvent) => {
    if (event.type === 'email.opened') return Eye;
    if (event.type === 'email.clicked') return MousePointerClick;
    if (event.type === 'email.delivered') return CircleCheck;
    if (event.type === 'email.bounced' || event.type === 'email.failed' || event.type === 'email.suppressed' || event.type === 'email.complained') return CircleAlert;
    if (event.type === 'email.delivery_delayed') return Clock3;
    if (event.type === 'email.sent') return Send;
    return Circle;
  };

  const sortedEvents = $derived(
    [...(deliveryDetail?.events ?? [])].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
  );
</script>

{#if message?.folder === 'sent' && receipt}
  <section class="border-t border-[var(--fm-border)] pt-3 [overflow-wrap:anywhere]" aria-labelledby="delivery-title">
    <div class="flex flex-wrap items-center gap-x-2">
      <h2 id="delivery-title" bind:this={heading} tabindex="-1" class="mr-auto text-sm font-semibold text-[var(--fm-text)]">{t('mail.deliveryTimeline')}</h2>
      <StatusBadge status={receipt.status ?? ''} tone={receipt.tone}>{t(receipt.label)}</StatusBadge>
      {#if onReload}
        <button class="grid size-11 place-items-center rounded-[var(--radius-md)] text-[var(--fm-text-secondary)] hover:bg-[var(--fm-surface-hover)]" type="button"
          aria-label={t('mail.reloadReceipt')} title={t('mail.reloadReceipt')} disabled={pending || loading}
          onclick={(event) => {
            if (document.activeElement === event.currentTarget) heading?.focus();
            void onReload?.(message);
          }}>
          <RefreshCw class={loading ? 'size-4 animate-spin' : 'size-4'} aria-hidden="true" />
        </button>
      {/if}
      {#if onRetry}
        <button class="inline-flex min-h-11 items-center rounded-[var(--radius-md)] border border-[var(--fm-border)] px-3 text-xs font-semibold text-[var(--fm-text-secondary)] hover:bg-[var(--fm-surface-hover)]" type="button" onclick={() => onRetry?.(message)} disabled={pending}>{t('mail.retryDelivery')}</button>
      {/if}
    </div>
    {#if error}
      <p class="mt-1 text-sm text-[var(--fm-danger)]">{t('mail.receiptUnavailable')}</p>
    {:else if receipt.resultLabel}
      <p class="mt-1 text-sm text-[var(--fm-text-secondary)]">{t(receipt.resultLabel)}</p>
    {/if}
    <p class="mt-1 text-[13px] leading-5 text-[var(--fm-text-muted)]">{t('mail.deliveryDisclaimer')}</p>
    {#if deliveryDetail?.attention}
      {@const incident = deliveryDetail.attention}
      <div class="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-md)] border border-[var(--fm-border)] px-3 py-1">
        <p class="text-xs text-[var(--fm-text-secondary)]" role="status">{t(attentionKindLabel[incident.kind])} · {t(attentionStateLabel[incident.state])}</p>
        {#if onAttentionAction && (incident.state === 'open' || incident.state === 'acknowledged')}
          <Button variant="ghost" size="sm" disabled={pending || attentionPending || loading} onclick={(event) => {
            if (document.activeElement === event.currentTarget) heading?.focus({ preventScroll: true });
            void onAttentionAction?.({
              action: incident.state === 'open' ? 'acknowledge' : 'reopen', incident: { id: incident.id, version: incident.version }
            }, incident.messageId);
          }}>{t(incident.state === 'open' ? 'attention.acknowledge' : 'attention.reopen')}</Button>
        {/if}
      </div>
    {/if}
    {#if !error && loading && sortedEvents.length === 0}
      <p class="mt-4 flex items-center gap-2 text-xs text-[var(--fm-text-muted)]" role="status"><RefreshCw class="size-3.5 animate-spin" aria-hidden="true" />{t('mail.loadingReceipt')}</p>
    {:else if !error && sortedEvents.length === 0}
      <p class="mt-4 text-xs text-[var(--fm-text-muted)]">{t('mail.noDeliveryEvents')}</p>
    {:else if !error}
      <details class="mt-2 group" open>
        <summary class="fm-touch-target flex min-h-11 cursor-pointer list-none items-center gap-2 text-sm font-medium text-[var(--fm-text-secondary)]">
          <span class="transition-transform group-open:rotate-90" aria-hidden="true">›</span>
          {translateCount(i18n.locale, 'mail.viewDeliveryEvents', sortedEvents.length)}
        </summary>
        <ol class="relative ml-1 mt-1 pl-7" aria-label={t('mail.deliveryEventList')}>
          {#each sortedEvents as event (event.id)}
            {@const EventIcon = iconForEvent(event)}
            <li class="relative pb-4 last:pb-0">
              <span class="text-[var(--fm-text-secondary)] absolute -left-7 top-0 grid size-5 place-items-center rounded-full border border-[var(--fm-border)] bg-[var(--fm-surface)]" aria-hidden="true">
                <EventIcon class="size-3" />
              </span>
              {#if event.id !== sortedEvents.at(-1)?.id}<span class="absolute -left-[18px] top-5 h-[calc(100%-10px)] w-px bg-[var(--fm-border)]" aria-hidden="true"></span>{/if}
              <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <span class="text-sm font-medium text-[var(--fm-text)]">{eventLabels[event.type] ?? event.type}</span>
                <time class="text-xs tabular-nums text-[var(--fm-text-muted)]" datetime={event.createdAt} title={new Date(event.createdAt).toISOString()}>{dateFormat.format(new Date(event.createdAt))}</time>
              </div>
              {#if event.providerMessageId}
                <p class="mt-1 text-xs leading-5 text-[var(--fm-text-muted)]">{t('mail.providerId')} <bdi class="font-mono">{event.providerMessageId}</bdi></p>
              {/if}
            </li>
          {/each}
        </ol>
      </details>
    {/if}
  </section>
{/if}
