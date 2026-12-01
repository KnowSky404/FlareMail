<script lang="ts">
  import { AlignLeft, ExternalLink, FileCode2, FileDown, Image, ImageOff, Info, MoreHorizontal } from '@lucide/svelte';
  import { DropdownMenu, IconButton, Tooltip } from '$lib/components/ui';
  import { buttonClass } from '$lib/components/ui/styles';
  import type { MessageBodyView } from '$lib/domain/mail';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  let { messageId, view, onViewChange, onReportIssue }: {
    messageId: string;
    view: MessageBodyView;
    onViewChange: (view: MessageBodyView) => void;
    onReportIssue?: () => void;
  } = $props();
  const { t } = useLocale();
  const runtimeId = $props.id();
  let displayActionsOpen = $state(false);
  const hint = $derived(view === 'unsafe' ? t('mail.unsafeHtmlNote') : view === 'html' ? t('mail.remoteImageNote') : t('mail.plainTextSecurityNote'));
  const htmlLabel = $derived(t(view === 'unsafe' ? 'mail.remoteImagesOn' : 'mail.safeHtml'));
  const imageAction = $derived(t(view === 'unsafe' ? 'mail.blockRemoteImages' : 'mail.remoteImages'));
  const htmlUrl = $derived(`/api/workspace/messages/${encodeURIComponent(messageId)}/html?mode=${view === 'unsafe' ? 'unsafe' : 'safe'}`);

  function downloadDisplayReport() {
    const report = {
      version: 1, messageId, generatedAt: new Date().toISOString(), view,
      remoteImagesAllowed: view === 'unsafe',
      viewport: { width: window.innerWidth, height: window.innerHeight }, userAgent: navigator.userAgent
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `flaremail-html-display-${messageId.replace(/[^A-Za-z0-9._-]/gu, '_').slice(0, 80)}.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
    displayActionsOpen = false;
    onReportIssue?.();
  }
</script>

<div class="message-view-controls flex min-w-0 flex-wrap items-center gap-0.5">
  <div class="view-modes inline-flex items-center gap-0.5" role="group" aria-label={t('mail.bodyTitle')}>
    <IconButton size="sm" ariaLabel={t('mail.plainText')} ariaPressed={view === 'text'} containTooltipEscape onclick={() => onViewChange('text')}>
      <AlignLeft class="size-4" aria-hidden="true" />
    </IconButton>
    <IconButton size="sm" ariaLabel={htmlLabel} ariaPressed={view !== 'text'} containTooltipEscape
      class={view === 'unsafe' ? 'view-remote-active' : ''} onclick={() => { if (view !== 'unsafe') onViewChange('html'); }}>
      <FileCode2 class="size-4" aria-hidden="true" />
    </IconButton>
  </div>
  <Tooltip content={hint} side="bottom" floating containEscape>
    {#snippet trigger(tooltipId, showDetails)}
      <button type="button" class={buttonClass('ghost', 'sm', 'aspect-square !px-0')} aria-label={t('mail.viewHelp')} aria-describedby={tooltipId} onclick={(event) => { event.currentTarget.focus(); showDetails(); }}><Info class="size-4" aria-hidden="true" /></button>
    {/snippet}
  </Tooltip>
  <DropdownMenu id={`display-actions-${runtimeId}`} open={displayActionsOpen} align="end" viewportAware showChevron={false} triggerAriaLabel={t('mail.displayOptions')} triggerTitle={t('mail.displayOptions')} class="message-display-actions" onOpenChange={(open) => (displayActionsOpen = open)}>
    {#snippet trigger()}<MoreHorizontal class="size-4" aria-hidden="true" />{/snippet}
    {#snippet children()}
      <button class="display-action" role="menuitem" type="button" aria-label={imageAction}
        aria-describedby={view !== 'unsafe' ? `remote-images-${runtimeId}` : undefined}
        onclick={() => onViewChange(view === 'unsafe' ? 'html' : 'unsafe')}>
        {#if view === 'unsafe'}<ImageOff class="size-4 shrink-0" aria-hidden="true" />{:else}<Image class="size-4 shrink-0" aria-hidden="true" />{/if}
        <span>
          {imageAction}
          {#if view !== 'unsafe'}<span class="display-note" id={`remote-images-${runtimeId}`}>{t('mail.remoteImagesRisk')}</span>{/if}
        </span>
      </button>
      <a class="display-action" role="menuitem" href={`${htmlUrl}&print=1`} target="_blank" rel="noopener noreferrer"><ExternalLink class="size-4" aria-hidden="true" />{t('mail.printView')}</a>
      <button class="display-action" role="menuitem" type="button" onclick={downloadDisplayReport}><FileDown class="size-4" aria-hidden="true" />{t('mail.displayReport')}</button>
    {/snippet}
  </DropdownMenu>
</div>

<style>
  .view-modes :global(button[aria-pressed='true']) { color: var(--fm-primary); background: var(--fm-primary-soft); }
  .view-modes :global(button.view-remote-active[aria-pressed='true']) { color: var(--fm-warning); background: var(--fm-warning-soft); }
  :global(.message-display-actions .fm-menu-trigger) { width: 32px; height: 32px; border-radius: var(--radius-md); color: var(--fm-text-secondary); }
  :global(.message-display-actions .fm-menu-trigger:hover) { background: var(--fm-surface-hover); color: var(--fm-text); }
  :global(.message-display-actions [role='menu']) { width: 16rem; }
  .display-action { display: flex; width: 100%; min-height: 36px; align-items: center; gap: 8px; padding: 8px 10px; border-radius: var(--radius-md); font-size: 12px; text-align: left; color: var(--fm-text-secondary); }
  .display-note { display: block; margin-top: 2px; color: var(--fm-text-muted); font-size: 11px; line-height: 1.4; }
  .display-action:hover { background: var(--fm-surface-hover); color: var(--fm-text); }
  @media (max-width: 900px) {
    :global(.message-display-actions .fm-menu-trigger) { width: 44px; height: 44px; }
    .display-action { min-height: 44px; }
  }
</style>
