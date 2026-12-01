<script lang="ts">
  import { Button, Dialog, Select, Switch, TextField } from '$lib/components/ui';
  import type { MailAiApiFormat, MailAiProviderSettings, MailAiProviderSettingsAction } from '$lib/domain/mail/ai';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  let {
    provider, pending, error, conflicted, readonly, restoreFocusElement, onSave, onClose, onReload
  }: {
    provider: MailAiProviderSettings | null;
    pending: boolean;
    error: string;
    conflicted: boolean;
    readonly: boolean;
    restoreFocusElement: HTMLElement | null;
    onSave: (value: Extract<MailAiProviderSettingsAction, { action: 'save-provider' }>['provider']) => void;
    onClose: () => void;
    onReload: () => void;
  } = $props();

  const { t } = useLocale();
  let form = $state<HTMLFormElement>();
  // This dialog is mounted per edit and its unsaved fields are scoped to that edit.
  let name = $derived(provider?.name ?? '');
  let enabled = $derived(provider?.enabled ?? true);
  let baseUrl = $derived(provider?.baseUrl ?? '');
  let model = $derived(provider?.model ?? '');
  let apiFormat = $derived<MailAiApiFormat>(provider?.apiFormat ?? 'chat-completions');
  let timeout = $derived(String(provider?.timeoutMs ?? 15000));
  let inputLimit = $derived(String(provider?.maxInputChars ?? 16000));
  let apiKey = $state('');
  let clearApiKey = $state(false);
  let keyError = $state('');
  let timeoutError = $state('');
  let inputLimitError = $state('');

  const formats = [
    { value: 'chat-completions', label: 'Chat Completions' },
    { value: 'responses', label: 'Responses API' }
  ];

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (pending || conflicted || readonly) return;

    timeoutError = /^[0-9]+$/u.test(timeout) && Number(timeout) >= 100 && Number(timeout) <= 30000
      ? '' : t('aiSettings.invalidTimeout');
    inputLimitError = /^[0-9]+$/u.test(inputLimit) && Number(inputLimit) >= 256 && Number(inputLimit) <= 32000
      ? '' : t('aiSettings.invalidInputLimit');

    const address = baseUrl.trim();
    const key = apiKey;
    let canonicalAddress = address;
    if (address) {
      try { canonicalAddress = new URL(address).href.replace(/\/+$/u, ''); } catch { /* Server validates the submitted address. */ }
    }
    const replacesEndpoint = provider?.hasApiKey && canonicalAddress !== provider.baseUrl;
    if (replacesEndpoint && !key && !clearApiKey) keyError = t('aiSettings.keyReentryRequired');
    else if (enabled && (clearApiKey || (!key && !provider?.hasApiKey))) keyError = t('aiSettings.keyRequired');
    else if (/\s/u.test(key)) keyError = t('aiSettings.invalidKey');
    else keyError = '';

    if (keyError || timeoutError || inputLimitError) {
      const field = keyError ? '#ai-provider-key' : timeoutError ? '#ai-provider-timeout' : '#ai-provider-input-limit';
      form?.querySelector<HTMLElement>(field)?.focus();
      return;
    }

    onSave({
      ...(provider ? { id: provider.id } : {}),
      name: name.trim(), enabled, baseUrl: address, model: model.trim(), apiFormat,
      timeoutMs: Number(timeout), maxInputChars: Number(inputLimit),
      ...(key ? { apiKey: key } : {}),
      ...(clearApiKey ? { clearApiKey: true } : {})
    });
    apiKey = '';
  }
</script>

<Dialog
  open id="ai-provider-dialog" backdropClass="z-[110]"
  title={t(readonly ? 'aiSettings.viewProvider' : provider ? 'aiSettings.editProvider' : 'aiSettings.addProvider')}
  {restoreFocusElement} fallbackFocus="#ai-add-provider"
  initialFocus="#ai-provider-name" dismissible={!pending} closeOnBackdrop={false}
  onClose={onClose}
>
  <form bind:this={form} id="ai-provider-form" class="grid min-w-0 gap-4" onsubmit={submit}>
    {#if error}
      <div class="grid gap-2">
        <p role="alert" class="text-sm text-[var(--fm-danger)]">{error}</p>
        {#if conflicted}<div><Button size="sm" variant="outline" disabled={pending || readonly} onclick={onReload}>{t('aiSettings.reload')}</Button></div>{/if}
      </div>
    {/if}
    <TextField id="ai-provider-name" label={t('aiSettings.providerName')} bind:value={name} maxlength={80} required disabled={pending || readonly} />
    <TextField id="ai-provider-base" label={t('aiSettings.baseUrl')} type="url" bind:value={baseUrl} placeholder="https://api.example.com/v1" maxlength={2048} required={enabled} disabled={pending || readonly} hint={t('aiSettings.endpointHint')} />
    <div class="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
      <TextField id="ai-provider-model" label={t('aiSettings.model')} bind:value={model} maxlength={128} required={enabled} disabled={pending || readonly} />
      <Select id="ai-provider-format" label={t('aiSettings.format')} value={apiFormat} options={formats} disabled={pending || readonly} onchange={(value) => apiFormat = value as MailAiApiFormat} />
    </div>
    <TextField id="ai-provider-key" label="API Key" type="password" autocomplete="new-password" bind:value={apiKey} maxlength={4096} disabled={pending || readonly || clearApiKey} hint={t(provider?.hasApiKey ? 'aiSettings.keySaved' : 'aiSettings.keyMissing')} error={keyError} oninput={() => keyError = ''} />
    {#if provider?.hasApiKey && !enabled && !readonly}
      <Switch id="ai-provider-clear-key" label={t('aiSettings.clearKey')} checked={clearApiKey} disabled={pending || readonly} onchange={(checked) => { clearApiKey = checked; apiKey = ''; keyError = ''; }} />
    {/if}
    <div class="grid min-w-0 grid-cols-2 gap-4">
      <TextField id="ai-provider-timeout" label={t('aiSettings.timeout')} type="number" bind:value={timeout} required disabled={pending || readonly} hint="100–30000" error={timeoutError} oninput={() => timeoutError = ''} />
      <TextField id="ai-provider-input-limit" label={t('aiSettings.inputLimit')} type="number" bind:value={inputLimit} required disabled={pending || readonly} hint="256–32000" error={inputLimitError} oninput={() => inputLimitError = ''} />
    </div>
    <Switch id="ai-provider-enabled" label={t('aiSettings.enableProvider')} checked={enabled} disabled={pending || readonly} onchange={(checked) => { enabled = checked; clearApiKey = false; keyError = ''; }} />
  </form>
  {#snippet footer()}
    {#if readonly}
      <Button variant="outline" onclick={onClose}>{t('common.close')}</Button>
    {:else}
      <Button variant="ghost" disabled={pending} onclick={onClose}>{t('common.cancel')}</Button>
      <Button type="submit" form="ai-provider-form" loading={pending} disabled={conflicted}>{t('aiSettings.saveProvider')}</Button>
    {/if}
  {/snippet}
</Dialog>
