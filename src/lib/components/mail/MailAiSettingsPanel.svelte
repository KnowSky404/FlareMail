<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte';
  import { Plus } from '@lucide/svelte';
  import { Banner, Button, Dialog, Select, Switch, TextField } from '$lib/components/ui';
  import { ClientApiError, requestJson } from '$lib/client/api';
  import { MAIL_AI_PROVIDER_LIMIT, parseMailAiLanguage, type MailAiBehaviorSettings, type MailAiProviderSettings, type MailAiProviderSettingsAction, type MailAiProviderSettingsView, type MailAiRoutingStrategy } from '$lib/domain/mail/ai';
  import { useLocale } from '$lib/i18n/runtime.svelte';
  import MailAiProviderDialog from './settings/MailAiProviderDialog.svelte';
  import MailAiProviderList from './settings/MailAiProviderList.svelte';
  import SettingsHeader from './settings/SettingsHeader.svelte';
  import SettingsSection from './settings/SettingsSection.svelte';

  let { active = true }: { active?: boolean } = $props();
  const i18n = useLocale();
  const { t } = i18n;
  const path = '/api/workspace/ai/settings/providers';
  const controller = new AbortController();

  type ProviderDialog = { kind: 'edit'; provider: MailAiProviderSettings | null } | { kind: 'delete'; provider: MailAiProviderSettings };
  type Write = MailAiProviderSettingsAction extends infer Action
    ? Action extends { revision: string } ? Omit<Action, 'revision'> : never
    : never;

  let response = $state<MailAiProviderSettingsView | null>(null);
  let settings = $state<MailAiBehaviorSettings>({ enabled: false, automaticClassification: false, summaryLanguage: 'auto', backgroundLanguage: 'zh-CN' });
  let defaultProviderId = $state<string | null>(null);
  let strategy = $state<MailAiRoutingStrategy>('default-only');
  let providersOpen = $state(true);
  let routingOpen = $state(false);
  let languageChoice = $state('auto');
  let languageError = $state('');
  let loading = $state(false);
  let saving = $state<Write['action'] | null>(null);
  let error = $state('');
  let saved = $state(false);
  let conflicted = $state(false);
  let routingChanged = $state(false);
  let dialog = $state<ProviderDialog | null>(null);
  let dialogError = $state('');
  let restoreFocusElement = $state<HTMLElement | null>(null);
  let routingForm = $state<HTMLFormElement>();

  const providers = $derived(response?.providers ?? []);
  const eligibleProviders = $derived(providers.filter((provider) => provider.enabled));
  const busy = $derived(loading || saving !== null);
  const editable = $derived(Boolean(response?.canSave));
  const panelError = $derived(error || (conflicted && !dialog ? t('aiSettings.conflict') : ''));
  const hasStagedRoutingScope = $derived(Boolean(response && destinations(providers, strategy, defaultProviderId) !== savedDestinations(response)));

  // Consent is scoped to the actual endpoints, independent of list order,
  // provider labels, or multiple entries using the same endpoint.
  function destinations(rows: MailAiProviderSettings[], routing: MailAiRoutingStrategy, defaultId: string | null) {
    return JSON.stringify([...new Set(rows.filter((row) => row.enabled && (routing === 'round-robin' || row.id === defaultId)).map((row) => row.baseUrl))].sort());
  }

  function savedDestinations(view: MailAiProviderSettingsView) {
    return destinations(view.providers, view.strategy, view.defaultProviderId);
  }

  function chooseLanguage(value: string) {
    languageChoice = ['auto', 'zh-CN', 'en'].includes(value) ? value : 'custom';
  }

  function applyResponse(next: MailAiProviderSettingsView, preserveDraft: boolean) {
    const previous = response;
    const changed = previous !== null && savedDestinations(previous) !== savedDestinations(next);
    routingChanged = changed;
    if (preserveDraft && previous) {
      if (settings.enabled === previous.settings.enabled || !next.providers.some((provider) => provider.enabled)) settings.enabled = next.settings.enabled;
      if (changed || settings.automaticClassification === previous.settings.automaticClassification) settings.automaticClassification = next.settings.automaticClassification;
      if (settings.summaryLanguage === previous.settings.summaryLanguage && !(languageChoice === 'custom' && settings.summaryLanguage === '')) {
        settings.summaryLanguage = next.settings.summaryLanguage;
        chooseLanguage(next.settings.summaryLanguage);
      }
      if (strategy === previous.strategy) strategy = next.strategy;
      if (defaultProviderId === previous.defaultProviderId || !next.providers.some((provider) => provider.id === defaultProviderId && provider.enabled)) {
        defaultProviderId = next.defaultProviderId;
      }
      settings.backgroundLanguage = next.settings.backgroundLanguage;
    } else {
      settings = { ...next.settings };
      strategy = next.strategy;
      defaultProviderId = next.defaultProviderId;
      chooseLanguage(next.settings.summaryLanguage);
      languageError = '';
    }
    response = next;
  }

  function showError(cause: unknown) {
    const code = cause instanceof ClientApiError ? cause.code : 'NETWORK_FAILURE';
    if (code === 'AI_SETTINGS_CONFLICT') return t('aiSettings.conflict');
    if (code === 'AI_KEY_REENTRY_REQUIRED') return t('aiSettings.keyReentryRequired');
    if (code === 'AI_KEY_REQUIRED') return t('aiSettings.keyRequired');
    if (code === 'AI_DEFAULT_PROVIDER_REQUIRED') return t('aiSettings.defaultRequired');
    if (code === 'AI_PROVIDER_LIMIT') return t('aiSettings.providerLimit', { count: MAIL_AI_PROVIDER_LIMIT });
    return t('aiSettings.error', { code });
  }

  async function load() {
    if (busy) return;
    loading = true;
    error = '';
    saved = false;
    try {
      const next = await requestJson<MailAiProviderSettingsView>(path, { signal: controller.signal });
      applyResponse(next, true);
      conflicted = false;
      if (dialog) closeDialog();
    } catch (cause) {
      if (!controller.signal.aborted) {
        if (dialog) dialogError = showError(cause);
        else error = showError(cause);
      }
    } finally {
      loading = false;
    }
  }

  async function write(action: Write) {
    if (!response?.canSave || busy || conflicted) return;
    saving = action.action;
    error = '';
    dialogError = '';
    saved = false;
    try {
      const next = await requestJson<MailAiProviderSettingsView>(path, {
        method: 'PATCH',
        signal: controller.signal,
        body: JSON.stringify({ ...action, revision: response.revision })
      });
      applyResponse(next, action.action !== 'save-settings');
      if (dialog) closeDialog();
      saved = true;
    } catch (cause) {
      if (!controller.signal.aborted) {
        conflicted = cause instanceof ClientApiError && cause.code === 'AI_SETTINGS_CONFLICT';
        if (dialog) dialogError = showError(cause);
        else error = showError(cause);
      }
    } finally {
      saving = null;
    }
  }

  async function saveSettings(event: SubmitEvent) {
    event.preventDefault();
    if (!editable || busy || conflicted) return;
    languageError = '';
    const summaryLanguage = settings.summaryLanguage === 'auto' ? 'auto' : parseMailAiLanguage(settings.summaryLanguage);
    if (!summaryLanguage) {
      languageError = t('aiSettings.invalidLanguage');
      saved = false;
      routingOpen = true;
      await tick();
      routingForm?.querySelector<HTMLElement>('#ai-settings-custom-language')?.focus();
      return;
    }
    if (settings.enabled && !defaultProviderId) {
      error = t('aiSettings.defaultRequired');
      saved = false;
      routingOpen = true;
      await tick();
      routingForm?.querySelector<HTMLElement>('#ai-settings-default-provider')?.focus();
      return;
    }
    await write({
      action: 'save-settings',
      settings: {
        ...settings,
        automaticClassification: settings.enabled && !hasStagedRoutingScope && settings.automaticClassification,
        summaryLanguage,
        backgroundLanguage: i18n.locale
      },
      defaultProviderId,
      strategy
    });
  }

  function openDialog(target: ProviderDialog, trigger: HTMLElement | null) {
    if (busy || (!editable && (target.kind !== 'edit' || !target.provider))) return;
    dialogError = conflicted ? t('aiSettings.conflict') : '';
    restoreFocusElement = trigger;
    dialog = target;
  }

  function closeDialog() {
    dialog = null;
    dialogError = '';
  }

  function stageDefault(provider: MailAiProviderSettings) {
    defaultProviderId = provider.id;
    routingOpen = true;
    saved = false;
    dialogError = '';
  }

  $effect(() => {
    if (active) {
      providersOpen = true;
      routingOpen = false;
    } else {
      closeDialog();
    }
  });

  onMount(() => { void load(); });
  onDestroy(() => controller.abort());
</script>

<div class="ai-settings">
  <SettingsHeader title={t('aiSettings.title')}>
    {#snippet actions()}
      {#if conflicted || (error && !response)}
        <Button variant="outline" disabled={busy} onclick={() => void load()}>{t('aiSettings.reload')}</Button>
      {/if}
      <Button type="submit" form="ai-routing-form" loading={saving === 'save-settings'} disabled={!editable || busy || conflicted}>{t('settings.save')}</Button>
    {/snippet}
  </SettingsHeader>

  {#if panelError}<Banner variant="danger">{panelError}</Banner>{/if}
  {#if saved}<p role="status" class="feedback">{t('aiSettings.saved')}</p>{/if}
  {#if routingChanged}<Banner variant="warning">{t('aiSettings.automationReconfirm')}</Banner>{/if}
  {#if loading && !response}<p role="status" class="feedback">{t('common.loading')}</p>{/if}
  {#if response}
    {#if !editable}<Banner>{t('aiSettings.unavailable')}</Banner>{/if}
    <SettingsSection title={t('aiSettings.providers')} bind:open={providersOpen}>
      {#snippet actions()}
        <Button id="ai-add-provider" variant="outline" size="sm" disabled={!editable || busy || providers.length >= MAIL_AI_PROVIDER_LIMIT} onclick={(event) => { providersOpen = true; openDialog({ kind: 'edit', provider: null }, event.currentTarget as HTMLElement); }}>
          <Plus size={16} aria-hidden="true" />{t('aiSettings.addProvider')}
        </Button>
      {/snippet}
      {#if providers.length}
        {#if response.source === 'server'}<p class="source-note">{t('aiSettings.serverProviderHint')}</p>{/if}
        <MailAiProviderList {providers} defaultProviderId={response.defaultProviderId} draftDefaultProviderId={defaultProviderId} {editable} pending={busy}
          onEdit={(provider, trigger) => openDialog({ kind: 'edit', provider }, trigger)}
          onDefault={stageDefault}
          onDelete={(provider, trigger) => openDialog({ kind: 'delete', provider }, trigger)} />
        {#if providers.length >= MAIL_AI_PROVIDER_LIMIT}<p class="feedback">{t('aiSettings.providerLimit', { count: MAIL_AI_PROVIDER_LIMIT })}</p>{/if}
      {:else}
        <p class="feedback">{t('aiSettings.emptyProviders')}</p>
      {/if}
    </SettingsSection>
    <SettingsSection title={t('aiSettings.routingAndBehavior')} bind:open={routingOpen}>
      <form id="ai-routing-form" bind:this={routingForm} class="routing-form" onsubmit={saveSettings}>
        <div class="routing-fields">
          <Select id="ai-settings-default-provider" label={t('aiSettings.defaultProvider')} value={defaultProviderId ?? ''}
            options={eligibleProviders.length ? eligibleProviders.map((provider) => ({ label: provider.name, value: provider.id })) : [{ value: '', label: t('aiSettings.noEnabledProviders') }]}
            disabled={!editable || busy || !eligibleProviders.length} onchange={(value) => { defaultProviderId = value || null; saved = false; }} />
          <Select id="ai-settings-routing" label={t('aiSettings.routingStrategy')} value={strategy} options={[
            { value: 'default-only', label: t('aiSettings.defaultOnly') },
            { value: 'round-robin', label: t('aiSettings.roundRobin') }
          ]} disabled={!editable || busy} onchange={(value) => { strategy = value as MailAiRoutingStrategy; saved = false; }} />
        </div>
        <p class="field-note">{t(strategy === 'round-robin' ? 'aiSettings.roundRobinHint' : 'aiSettings.defaultOnlyHint')}</p>
        <div class="behavior-fields">
          <Switch id="ai-settings-enabled" label={t('aiSettings.enabled')} description={t('aiSettings.privacy')} checked={settings.enabled}
            disabled={!editable || busy || (!eligibleProviders.length && !settings.enabled)}
            onchange={(checked) => { settings.enabled = checked; if (!checked) settings.automaticClassification = false; saved = false; }} />
          <Switch id="ai-settings-classification" label={t('aiSettings.automaticClassification')} description={t('aiSettings.classificationConsent')}
            checked={settings.automaticClassification && !hasStagedRoutingScope}
            disabled={!editable || busy || !settings.enabled || hasStagedRoutingScope} onchange={(checked) => { settings.automaticClassification = checked; saved = false; }} />
          {#if hasStagedRoutingScope && settings.enabled}<p class="field-note">{t('aiSettings.saveRoutingFirst')}</p>{/if}
        </div>
        <div class="routing-fields">
          <Select id="ai-settings-language" label={t('aiSettings.summaryLanguage')} value={languageChoice}
            options={[{ value: 'auto', label: t('aiSettings.followInterface') }, { value: 'zh-CN', label: '简体中文' }, { value: 'en', label: 'English' }, { value: 'custom', label: t('aiSettings.customLanguage') }]}
            disabled={!editable || busy} onchange={(value) => { languageChoice = value; settings.summaryLanguage = value === 'custom' ? '' : value; languageError = ''; saved = false; }} />
          {#if languageChoice === 'custom'}
            <TextField id="ai-settings-custom-language" label={t('aiSettings.languageCode')} bind:value={settings.summaryLanguage}
              placeholder="ja / zh-TW / fr" maxlength={64} disabled={!editable || busy} error={languageError} hint={t('aiSettings.languageCodeHint')} oninput={() => { languageError = ''; saved = false; }} />
          {/if}
        </div>
        {#if languageChoice === 'auto'}<p class="field-note">{t('aiSettings.backgroundLanguageHint', { language: settings.backgroundLanguage })}</p>{/if}
      </form>
    </SettingsSection>
  {/if}
</div>

{#if active && dialog?.kind === 'edit'}
  <MailAiProviderDialog provider={dialog.provider} pending={busy} error={dialogError} {conflicted} readonly={!editable} {restoreFocusElement}
    onClose={closeDialog} onReload={() => void load()} onSave={(provider) => void write({ action: 'save-provider', provider })} />
{:else if active && dialog?.kind === 'delete'}
  <Dialog open id="ai-provider-delete-dialog" backdropClass="z-[110]" title={t('aiSettings.deleteProvider')} description={t('aiSettings.deleteProviderDescription', { name: dialog.provider.name })}
    size="sm" {restoreFocusElement} fallbackFocus="#ai-add-provider" initialFocus="#ai-provider-delete-cancel" dismissible={!busy} closeOnBackdrop={false} onClose={closeDialog}>
    {#if dialogError}<Banner variant="danger">{dialogError}</Banner>{/if}
    {#snippet footer()}
      <Button id="ai-provider-delete-cancel" variant="ghost" disabled={busy} onclick={closeDialog}>{t('common.cancel')}</Button>
      {#if conflicted}
        <Button variant="outline" disabled={busy} onclick={() => void load()}>{t('aiSettings.reload')}</Button>
      {:else}
        <Button variant="danger" loading={saving === 'delete-provider'} disabled={busy}
          onclick={() => { if (dialog?.kind === 'delete') void write({ action: 'delete-provider', providerId: dialog.provider.id }); }}>{t('aiSettings.deleteProvider')}</Button>
      {/if}
    {/snippet}
  </Dialog>
{/if}

<style>
  .ai-settings { min-width: 0; }
  .ai-settings > :global([role="alert"]), .ai-settings > :global([role="status"]) { margin-bottom: 8px; }
  .source-note, .feedback, .field-note { color: var(--fm-text-secondary); font-size: 13px; }
  .source-note { margin-bottom: 12px; }
  .routing-form, .behavior-fields { display: grid; min-width: 0; gap: 12px; }
  .routing-fields { display: grid; min-width: 0; gap: 16px; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .behavior-fields { border-block: 1px solid var(--fm-border); padding-block: 12px; }
  @media (max-width: 640px) {
    .routing-fields { grid-template-columns: minmax(0, 1fr); }
  }
</style>
