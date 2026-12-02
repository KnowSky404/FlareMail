<script lang="ts">
  import { formatApiError } from '$lib/client/api-error';
  import { onMount, tick, untrack } from 'svelte';
  import Badge from '$lib/components/ui/Badge.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import Pagination from '$lib/components/ui/Pagination.svelte';
  import Select from '$lib/components/ui/Select.svelte';
  import { createPageScroll } from '$lib/client/page-scroll';
  import { CursorPager } from '$lib/client/cursor-pager';
  import SettingsHeader from './settings/SettingsHeader.svelte';
  import SettingsSection from './settings/SettingsSection.svelte';
  import Switch from '$lib/components/ui/Switch.svelte';
  import {
    confirmTelegramBinding,
    createTelegramBinding,
    fetchTelegramSettings,
    fetchTelegramDeliveries,
    type TelegramDeliveryPage,
    retryTelegramDelivery,
    sendTelegramTest,
    setupTelegram,
    unbindTelegram,
    updateTelegramSettings,
    type TelegramSettingsStatus
  } from '$lib/client/telegram-api';
  import { useLocale } from '$lib/i18n/runtime.svelte';
  import { isSupportedLocale } from '$lib/i18n/locale';
  import type { TelegramSettingsPatch } from '$lib/domain/telegram-settings';

  let { active = true }: { active?: boolean } = $props();
  let mounted = $state(false);
  let bindingOpen = $state(true);
  let optionsOpen = $state(false);
  let interactionOpen = $state(false);
  let historyOpen = $state(false);
  let history = $state<TelegramDeliveryPage>({ deliveries: [], nextCursor: null, hasMore: false });
  let historyPage = $state(1);
  let historyElement = $state<HTMLDivElement>();
  const scrollHistoryPage = createPageScroll();
  function turnHistoryPage(direction: -1 | 1) {
    return scrollHistoryPage(historyElement, 'telegram', historyPage, () => direction < 0 ? historyPager.previous() : historyPager.next(), () => historyPage, () => active ? 'telegram' : '');
  }
  let historyLoading = $state(false);
  let historyError = $state('');
  const historyPager = new CursorPager(fetchTelegramDeliveries, {
    onResult: (result, page) => { history = result; historyPage = page; historyError = ''; },
    onLoading: (pending) => { historyLoading = pending; },
    onError: () => { historyError = t('mail.listError'); }
  });
  $effect(() => {
    const visible = active;
    if (!mounted) return;
    untrack(() => {
      if (!visible) { cancelRefresh(); historyPager.cancel(); return; }
      bindingOpen = true;
      optionsOpen = false;
      interactionOpen = false;
      historyOpen = false;
      void (async () => { await refresh(); if (active && !disposed && telegramState?.schemaReady) await historyPager.load(historyPage, true); })();
    });
  });
  let telegramState = $state<TelegramSettingsStatus | null>(null);
  let bindingLink = $state<string | null>(null);
  let bindingExpiresAt = $state<string | null>(null);
  let bindingCommandElement = $state<HTMLTextAreaElement>();
  const bindingCommand = $derived(bindingLink ? `/start ${new URL(bindingLink).searchParams.get('start') ?? ''}` : '');
  let generatedLinkElement = $state<HTMLDivElement>();
  let candidateElement = $state<HTMLDivElement>();
  let loading = $state(true);
  let action = $state('');
  let error = $state('');
  let message = $state('');
  let bindingExpired = $state(false);
  let disposed = false;
  let refreshRevision = 0;
  let refreshController: AbortController | undefined;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  const i18n = useLocale();
  const { t } = i18n;
  const interactionPermissions = $derived([
    { key: 'bodyEnabled', label: t('telegram.allowBody'), description: t('telegram.allowBodyDescription') },
    { key: 'replyEnabled', label: t('telegram.allowReply'), description: t('telegram.allowReplyDescription') },
    { key: 'organizeEnabled', label: t('telegram.allowOrganize'), description: t('telegram.allowOrganizeDescription') },
    { key: 'blockSenderEnabled', label: t('telegram.allowBlockSender'), description: t('telegram.allowBlockSenderDescription') }
  ] as const);

  const deliveryStatusLabels = $derived<Record<TelegramSettingsStatus['recentDeliveries'][number]['status'], string>>({
    pending: t('telegram.statusPending'),
    processing: t('telegram.statusProcessing'),
    retryable: t('telegram.statusRetryable'),
    sent: t('telegram.statusSent'),
    failed: t('telegram.statusFailed'),
    unknown_delivery: t('telegram.statusUnknown'),
    cancelled: t('telegram.statusCancelled')
  });

  function formatDate(value: string | null, timezone = telegramState?.timezone ?? 'UTC') {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.valueOf())) return '—';
    try {
      return new Intl.DateTimeFormat(i18n.locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: timezone || 'UTC' }).format(date);
    } catch {
      return new Intl.DateTimeFormat(i18n.locale, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(date);
    }
  }

  function errorMessage(value: unknown) {
    return formatApiError(value, t, t('telegram.updateError'));
  }

  function cancelRefresh() {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = undefined;
    // Aborting alone cannot prevent a response already being parsed from
    // overwriting a newer confirmation/settings mutation.
    refreshRevision += 1;
    refreshController?.abort();
    refreshController = undefined;
  }

  function scheduleRefresh() {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = undefined;
    if (disposed || !active) return;
    // Use the challenge lifetime, not a fixed attempt count: Telegram may
    // stay in the foreground for several minutes before the user returns.
    const expiresAt = bindingExpiresAt ? Date.parse(bindingExpiresAt) : NaN;
    bindingExpired = Boolean(bindingLink) && (!Number.isFinite(expiresAt) || expiresAt <= Date.now());
    if (action || !bindingLink || bindingExpired || document.visibilityState === 'hidden' ||
      telegramState?.binding?.state === 'active' || telegramState?.binding?.state === 'candidate') return;
    pollTimer = setTimeout(() => void refresh(), Math.min(5_000, expiresAt - Date.now()));
  }

  async function refresh() {
    cancelRefresh();
    if (disposed || !active) return;
    if (!telegramState) loading = true;
    const revision = refreshRevision;
    const controller = new AbortController();
    refreshController = controller;
    try {
      const result = await fetchTelegramSettings(controller.signal);
      if (disposed || revision !== refreshRevision) return;
      const revealCandidate = result.binding?.state === 'candidate' && telegramState?.binding?.state !== 'candidate';
      telegramState = result;
      error = '';
      if (result.binding?.state === 'active') {
        bindingLink = null;
        bindingExpiresAt = null;
      }
      if (revealCandidate && active) {
        bindingOpen = true;
        await tick();
        if (disposed || revision !== refreshRevision) return;
        candidateElement?.focus({ preventScroll: true });
        candidateElement?.scrollIntoView({ block: 'center' });
      }
    } catch (value) {
      if (disposed || revision !== refreshRevision) return;
      error = errorMessage(value);
    } finally {
      if (!disposed && revision === refreshRevision) {
        refreshController = undefined;
        loading = false;
        scheduleRefresh();
      }
    }
  }

  onMount(() => {
    const resume = () => {
      if (!active || document.visibilityState === 'hidden') { cancelRefresh(); historyPager.cancel(); }
      else if (!action) void refresh();
    };
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', resume);
    mounted = true;
    return () => {
      disposed = true;
      historyPager.reset();
      cancelRefresh();
      window.removeEventListener('focus', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  });

  async function beginBinding() {
    cancelRefresh();
    action = 'bind';
    error = '';
    message = '';
    try {
      const result = await createTelegramBinding();
      bindingLink = result.deepLink;
      bindingExpiresAt = result.expiresAt;
      bindingExpired = false;
      message = t('telegram.bindingInstructions');
      await refresh();
      await tick();
      if (active) { generatedLinkElement?.focus(); generatedLinkElement?.scrollIntoView({ block: 'center' }); }
    } catch (value) {
      error = errorMessage(value);
    } finally {
      action = '';
      scheduleRefresh();
    }
  }

  async function connectTelegram() {
    cancelRefresh();
    action = 'setup';
    error = '';
    message = '';
    try {
      const result = await setupTelegram();
      message = t('telegram.connected', { username: result.botUsername });
      await refresh();
    } catch (value) {
      error = errorMessage(value);
    } finally {
      action = '';
      scheduleRefresh();
    }
  }

  async function copyBindingCommand() {
    try {
      await navigator.clipboard.writeText(bindingCommand);
      message = t('telegram.commandCopied');
    } catch {
      if (active) { bindingCommandElement?.focus(); bindingCommandElement?.select(); }
      message = t('telegram.commandCopyFailed');
    }
  }

  async function confirmBinding() {
    cancelRefresh();
    action = 'confirm';
    error = '';
    try {
      telegramState = await confirmTelegramBinding();
      bindingLink = null;
      message = t('telegram.bindingConfirmed');
    } catch (value) {
      error = errorMessage(value);
    } finally {
      action = '';
      scheduleRefresh();
    }
  }

  async function changeSettings(input: TelegramSettingsPatch) {
    if (action || telegramState?.binding?.state !== 'active') return;
    cancelRefresh();
    action = 'settings';
    error = '';
    message = '';
    try {
      const result = await updateTelegramSettings(input);
      telegramState = { ...telegramState, userEnabled: result.settings.enabled, binding: { ...telegramState.binding, ...result.settings } };
      message = t('telegram.settingsSaved');
    } catch (value) {
      error = errorMessage(value);
    } finally {
      action = '';
      scheduleRefresh();
    }
  }

  async function testNotification() {
    cancelRefresh();
    action = 'test';
    error = '';
    try {
      await sendTelegramTest();
      message = t('telegram.testSent');
    } catch (value) {
      error = errorMessage(value);
    } finally {
      action = '';
      scheduleRefresh();
    }
  }

  async function removeBinding() {
    if (!window.confirm(t('telegram.unbindConfirm'))) return;
    cancelRefresh();
    action = 'unbind';
    error = '';
    try {
      telegramState = await unbindTelegram();
      bindingLink = null;
      message = t('telegram.unbound');
    } catch (value) {
      error = errorMessage(value);
    } finally {
      action = '';
      scheduleRefresh();
    }
  }

  async function retry(id: string) {
    if (!window.confirm(t('telegram.retryConfirm'))) return;
    cancelRefresh();
    action = `retry:${id}`;
    error = '';
    try {
      await retryTelegramDelivery(id);
      message = t('telegram.retryQueued');
      await refresh();
      if (active) await historyPager.load(historyPage, true);
    } catch (value) {
      error = errorMessage(value);
    } finally {
      action = '';
      scheduleRefresh();
    }
  }
</script>

<SettingsHeader title={t('telegram.title')} description={t('telegram.description')} />
{#if message}<p class="feedback" role="status" aria-live="polite">{message}</p>{/if}
{#if error}<p class="feedback error" role="alert">{error}</p>{/if}
<SettingsSection title={t('telegram.accountBinding')} bind:open={bindingOpen}>
  {#if loading}
    <p class="muted" role="status">{t('telegram.loading')}</p>
  {:else if !telegramState}
    <Button variant="secondary" onclick={() => void refresh()}>{t('telegram.refreshStatus')}</Button>
  {:else if !telegramState.globalEnabled}
    <div class="notice"><Badge>{t('settings.disabled')}</Badge><span>{t('telegram.globalDisabled')}</span></div>
  {:else if !telegramState.configReady}
    <div class="notice warning"><Badge>{t('settings.needsConfiguration')}</Badge><span>{t('telegram.configMissing')}</span></div>
  {:else if !telegramState.schemaReady}
    <div class="notice warning"><Badge>{t('telegram.migrationRequired')}</Badge><span>{t('telegram.migrationDescription')}</span></div>
  {:else}
    <div class="stack">
      <div class="setup-strip">
        <div class="setup-copy">
          <strong>{t('telegram.connection')}</strong>
          <p class="muted">
            {telegramState.webhookStatus === 'registered' ? t('telegram.webhookRegistered')
              : telegramState.webhookStatus === 'update_required' ? t('telegram.webhookUpdateRequired')
              : t('telegram.connectionDescription')}
          </p>
        </div>
        <Button variant="secondary" loading={action === 'setup'} disabled={action !== ''} onclick={() => void connectTelegram()}>{t('telegram.connect')}</Button>
      </div>

      {#if telegramState.binding?.state === 'candidate'}
        <div class="stack" bind:this={candidateElement} tabindex="-1" role="group" aria-label={t('telegram.confirmBinding')}>
          <div class="notice"><Badge class="shrink-0 whitespace-nowrap">{t('telegram.pendingConfirmation')}</Badge><span>{t('telegram.candidateDetected')}</span></div>
          <p class="muted">{t('telegram.linkExpires', { date: formatDate(telegramState.binding.candidateExpiresAt ?? bindingExpiresAt) })} {t('telegram.notificationsRemainOff')}</p>
          <div class="actions"><Button loading={action === 'confirm'} disabled={action !== ''} onclick={() => void confirmBinding()}>{t('telegram.confirm')}</Button><Button variant="secondary" loading={action === 'bind'} disabled={action !== ''} onclick={() => void beginBinding()}>{t('telegram.regenerate')}</Button><Button variant="secondary" disabled={action !== ''} onclick={() => void refresh()}>{t('telegram.refreshStatus')}</Button></div>
        </div>
      {:else if telegramState.binding?.state === 'active'}
        <div class="stack">
          <div class="notice"><Badge class={telegramState.binding.enabled ? 'success' : ''}>{telegramState.binding.enabled ? t('telegram.enabled') : t('telegram.bound')}</Badge><span>{telegramState.binding.enabled ? t('telegram.enabledDescription') : t('telegram.boundDescription')}</span></div>
          <div class="identity-summary" role="group" aria-label={t('telegram.boundIdentityGroup')}>
            <span class="muted">{t('telegram.boundIdentity')}</span>
            <strong>{telegramState.binding.telegramDisplayName || t('telegram.user')}</strong>
            {#if telegramState.binding.telegramUsername}<span class="muted">@{telegramState.binding.telegramUsername}</span>{/if}
          </div>
          <div class="actions"><Button variant="danger" loading={action === 'unbind'} disabled={action !== ''} onclick={() => void removeBinding()}>{t('telegram.unbind')}</Button></div>
        </div>
      {:else}
        <div class="stack">
          <div class="notice"><Badge class="shrink-0 whitespace-nowrap">{t('telegram.unbound')}</Badge><span>{t('telegram.unboundDescription')}</span></div>
          <Button loading={action === 'bind'} disabled={action !== ''} onclick={() => void beginBinding()}>{t('telegram.generateLink')}</Button>
          {#if !bindingLink}<Button variant="secondary" disabled={action !== ''} onclick={() => void refresh()}>{t('telegram.refreshBinding')}</Button>{/if}
        </div>
      {/if}
    </div>
  {/if}

  {#if bindingLink && bindingExpired}
    <p class="feedback error" role="status">{t('telegram.linkExpired')}</p>
    <Button variant="secondary" disabled={action !== ''} onclick={() => void refresh()}>{t('telegram.refreshBinding')}</Button>
  {:else if bindingLink}
    <div class="generated-link" bind:this={generatedLinkElement} tabindex="-1" role="group" aria-label={t('telegram.generatedLink')}>
      <strong>{t('telegram.generatedLink')}</strong>
      <a class="bind-link fm-touch-target inline-flex items-center" href={bindingLink} target="_blank" rel="noreferrer">{t('telegram.openToBind')}</a>
      <label class="muted" for="telegram-binding-link">{t('telegram.copyFullLink')}</label>
      <textarea id="telegram-binding-link" class="link-value" readonly value={bindingLink} rows="3" onclick={(event) => event.currentTarget.select()}></textarea>
      <p class="muted">{t('telegram.commandInstruction')}</p>
      <label class="muted" for="telegram-binding-command">{t('telegram.fullCommand')}</label>
      <textarea id="telegram-binding-command" class="link-value" bind:this={bindingCommandElement} readonly value={bindingCommand} rows="2" onclick={(event) => event.currentTarget.select()}></textarea>
      <div class="actions"><Button variant="secondary" onclick={() => void copyBindingCommand()}>{t('telegram.copyCommand')}</Button><Button variant="secondary" disabled={action !== ''} onclick={() => void refresh()}>{t('telegram.refreshBinding')}</Button></div>
      <p class="muted">{t('telegram.linkExpires', { date: formatDate(bindingExpiresAt) })} {t('telegram.notStored')}</p>
    </div>
  {/if}

</SettingsSection>
{#if telegramState?.globalEnabled && telegramState.configReady && telegramState.schemaReady}
  <SettingsSection title={t('telegram.notificationOptions')} bind:open={optionsOpen}>
    {#if telegramState.binding?.state === 'active'}
      <div class="stack">
        <Switch
          id="telegram-enabled"
          checked={telegramState.binding.enabled}
          label={t('telegram.enableNotifications')}
          description={t('telegram.enableNotificationsDescription')}
          disabled={action !== ''}
          onchange={(checked) => void changeSettings({ enabled: checked })}
        />
        <Switch
          id="telegram-privacy"
          checked={telegramState.binding.privacyMode}
          label={t('telegram.privacyMode')}
          description={t('telegram.privacyModeDescription')}
          disabled={action !== ''}
          onchange={(checked) => void changeSettings({ privacyMode: checked })}
        />
        <Switch
          id="telegram-summary"
          checked={telegramState.binding.summaryEnabled}
          label={t('telegram.includeSummary')}
          description={t('telegram.includeSummaryDescription')}
          disabled={action !== '' || telegramState.binding.privacyMode}
          onchange={(checked) => void changeSettings({ summaryEnabled: checked })}
        />
        <Switch
          id="telegram-ai-summary"
          checked={telegramState.binding.aiSummaryEnabled}
          label={t('telegram.aiSummary')}
          description={t('telegram.aiSummaryDescription')}
          disabled={action !== '' || telegramState.binding.privacyMode || !telegramState.binding.summaryEnabled}
          onchange={(checked) => void changeSettings({ aiSummaryEnabled: checked })}
        />
        <p class="muted">{t('telegram.aiSummaryDependency')}</p>
        <div class="actions"><Button variant="secondary" loading={action === 'test'} disabled={!telegramState.binding.enabled || action !== ''} onclick={() => void testNotification()}>{t('telegram.sendTest')}</Button></div>
        {#if telegramState.binding.lastErrorCode}<p class="muted">{t('telegram.lastError')}：{telegramState.binding.lastErrorCode} · {formatDate(telegramState.binding.lastErrorAt)}</p>{/if}
      </div>
    {:else}
      <p class="muted">{t('telegram.bindToConfigureNotifications')}</p>
    {/if}
  </SettingsSection>
  <SettingsSection title={t('telegram.mailInteraction')} bind:open={interactionOpen}>
    {#if !telegramState.interactionSchemaReady}
      <p class="muted">{t('telegram.interactionMigrationRequired')}</p>
    {:else if telegramState.binding?.state === 'active'}
      {@const binding = telegramState.binding}
      <div class="stack">
        <p class="muted">{t('telegram.interactionPrivacyNotice')}</p>
        <Switch
          id="telegram-interaction"
          checked={binding.interactionEnabled}
          label={t('telegram.enableInteraction')}
          description={t('telegram.enableInteractionDescription')}
          disabled={action !== ''}
          onchange={(checked) => void changeSettings({ interactionEnabled: checked })}
        />
        {#if binding.privacyMode}
          <p class="muted">{t('telegram.interactionPausedForPrivacy')}</p>
        {/if}
        {#each interactionPermissions as permission (permission.key)}
          <Switch
            id={`telegram-${permission.key}`}
            checked={binding[permission.key]}
            label={permission.label}
            description={permission.description}
            disabled={action !== '' || !binding.interactionEnabled || binding.privacyMode}
            onchange={(checked) => void changeSettings({ [permission.key]: checked })}
          />
        {/each}
        <div class="telegram-locale">
          <Select
            id="telegram-language"
            label={t('telegram.botLanguage')}
            value={binding.locale}
            disabled={action !== ''}
            options={[{ value: 'zh-CN', label: t('common.zhCN') }, { value: 'en', label: t('common.en') }]}
            onchange={(value, event) => {
              (event.currentTarget as HTMLSelectElement).value = binding.locale;
              if (isSupportedLocale(value)) void changeSettings({ locale: value });
            }}
          />
        </div>
      </div>
    {:else}
      <p class="muted">{t('telegram.bindToConfigureInteraction')}</p>
    {/if}
  </SettingsSection>
{/if}
{#if telegramState?.schemaReady}
  <SettingsSection title={t('telegram.recentDeliveries')} bind:open={historyOpen}>
    <div bind:this={historyElement} class="history" aria-busy={historyLoading}>
      {#if historyError}
        <p class="feedback error" role="alert">{historyError}</p>
        <Button variant="secondary" disabled={historyLoading || action !== ''} onclick={() => void historyPager.load(historyPage, true)}>{t('mail.retry')}</Button>
      {/if}
      {#if historyLoading}<p role="status">{t('common.loading')}</p>{/if}
      {#each history.deliveries as delivery (delivery.id)}
        <div class="delivery-row">
          <div><strong>{delivery.subject || t('mail.noSubject')}</strong><span>{formatDate(delivery.receivedAt)} · {deliveryStatusLabels[delivery.status]}</span></div>
          {#if ['failed', 'retryable', 'unknown_delivery'].includes(delivery.status)}<Button variant="secondary" disabled={action !== '' || historyLoading} onclick={() => void retry(delivery.id)}>{delivery.status === 'unknown_delivery' ? t('telegram.manualRetry') : t('mail.retry')}</Button>{/if}
        </div>
      {/each}
      <Pagination page={historyPage} hasPrevious={historyPage > 1} hasNext={history.hasMore} empty={history.deliveries.length === 0}
        pending={historyLoading || action !== ''} onPrevious={() => turnHistoryPage(-1)} onNext={() => turnHistoryPage(1)} />
    </div>
  </SettingsSection>
{/if}

<style>
  .stack { display: grid; gap: var(--space-3); }
  .notice { display: flex; align-items: center; gap: var(--space-3); color: var(--fm-text-secondary); font-size: 13px; }
  .notice > span:last-child { min-width: 0; overflow-wrap: anywhere; }
  .notice.warning { color: var(--fm-warning); }
  .identity-summary { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-2); }
  .identity-summary strong { color: var(--fm-text); font-size: 13px; }
  .setup-strip { display: flex; align-items: center; justify-content: space-between; gap: var(--space-4); padding: var(--space-3); border: 1px solid var(--fm-border); border-radius: var(--radius-md); background: var(--fm-surface-subtle); }
  .setup-copy { display: grid; gap: var(--space-1); min-width: 0; }
  .setup-copy strong { color: var(--fm-text); font-size: 13px; }
  .muted { margin: 0; color: var(--fm-text-muted); font-size: 12px; line-height: 1.6; }
  .telegram-locale { width: min(100%, 16rem); }
  .bind-link { color: var(--fm-accent); font-size: 13px; overflow-wrap: anywhere; }
  .link-value { width: 100%; min-width: 0; box-sizing: border-box; padding: var(--space-2); border: 1px solid var(--fm-border); border-radius: var(--radius-md); background: var(--fm-surface); color: var(--fm-text); font: inherit; font-size: 13px; overflow-wrap: anywhere; resize: vertical; }
  .actions { display: flex; flex-wrap: wrap; gap: var(--space-3); align-items: center; }
  .generated-link { display: grid; gap: var(--space-2); margin-top: var(--space-4); padding-top: var(--space-4); border-top: 1px solid var(--fm-border); }
  .feedback { margin: 0 0 var(--space-3); color: var(--fm-success); font-size: 13px; }
  .feedback.error { color: var(--fm-danger); }
  .history { display: grid; gap: var(--space-2); }
  .delivery-row { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); padding: var(--space-2) 0; border-top: 1px solid var(--fm-border); }
  .delivery-row > div { min-width: 0; display: grid; gap: 2px; }
  .delivery-row strong, .delivery-row span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .delivery-row span { color: var(--fm-text-muted); font-size: 12px; }
  @media (max-width: 620px) { .setup-strip { align-items: flex-start; flex-direction: column; } }
  @media (max-width: 520px) { .delivery-row { align-items: flex-start; flex-direction: column; } }
</style>
