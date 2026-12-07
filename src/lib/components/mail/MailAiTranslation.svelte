<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { ClientApiError, requestJson } from '$lib/client/api';
  import { Button, ConfirmDialog, Select } from '$lib/components/ui';
  import {
    isMailAiTranslationLanguage, mailAiTranslationLanguages,
    type MailAiTranslation, type MailAiTranslationLanguage
  } from '$lib/domain/mail/ai';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  let { messageId, focusTab }: { messageId: string; focusTab: () => void } = $props();
  const i18n = useLocale();
  const { t } = i18n;
  const languageId = $props.id();
  let language = $state<MailAiTranslationLanguage>(untrack(() => i18n.locale));
  let confirm = $state(false);
  let busy = $state(false);
  let errorCode = $state('');
  let translations = $state<Partial<Record<MailAiTranslationLanguage, MailAiTranslation>>>({});
  let controller: AbortController | undefined;
  onDestroy(() => controller?.abort());

  const names = $derived(new Intl.DisplayNames([i18n.locale], { type: 'language' }));
  const options = $derived(mailAiTranslationLanguages.map((value) => ({ value, label: names.of(value) ?? value })));
  const result = $derived(translations[language]);
  const errorHints = {
    AI_BODY_EMPTY: 'ai.translationEmpty',
    AI_DISABLED: 'ai.disabled',
    AI_UNCONFIGURED: 'ai.unconfigured',
    AI_MESSAGE_UNSUPPORTED: 'ai.unsupported',
    AI_QUOTA_EXCEEDED: 'ai.translationQuota',
    AI_RATE_LIMITED: 'ai.providerRate',
    AI_PROVIDER_QUOTA: 'ai.providerQuota',
    AI_PROVIDER_AUTH: 'ai.providerAuth',
    AI_PROVIDER_FORBIDDEN: 'ai.providerForbidden',
    AI_PROVIDER_MODEL_NOT_FOUND: 'ai.providerModel',
    AI_PROVIDER_NOT_FOUND: 'ai.providerEndpoint',
    AI_PROVIDER_BAD_REQUEST: 'ai.providerRequest',
    AI_PROVIDER_UNAVAILABLE: 'ai.providerUnavailable',
    AI_TIMEOUT: 'ai.providerTimeout',
    AI_OUTPUT_LIMIT: 'ai.translationOutputLimit',
    AI_REFUSED: 'ai.translationRefused'
  } as const;
  const errorHint = $derived(errorHints[errorCode as keyof typeof errorHints]);

  function chooseLanguage(value: string) {
    if (!isMailAiTranslationLanguage(value)) return;
    language = value;
    errorCode = '';
  }

  async function translate() {
    if (busy) return;
    confirm = false;
    busy = true;
    errorCode = '';
    focusTab();
    const target = language;
    const request = new AbortController();
    controller = request;
    try {
      const translation = await requestJson<MailAiTranslation>(
        `/api/workspace/messages/${encodeURIComponent(messageId)}/ai/translate`,
        { method: 'POST', body: JSON.stringify({ language: target }), signal: request.signal }
      );
      if (!request.signal.aborted) translations[target] = translation;
    } catch (cause) {
      if (!request.signal.aborted) errorCode = cause instanceof ClientApiError ? cause.code : 'NETWORK_FAILURE';
    } finally {
      if (!request.signal.aborted) busy = false;
    }
  }
</script>

<div class="flex flex-wrap items-end gap-2">
  <Select id={languageId} label={t('ai.translationLanguage')} {options} value={language} disabled={busy} onchange={chooseLanguage} />
  <Button variant="secondary" size="sm" loading={busy} onclick={(event) => {
    (event.currentTarget as HTMLButtonElement).focus();
    confirm = true;
  }}>{t(result ? 'ai.translateAgain' : 'ai.translate')}</Button>
</div>
<p role="status" class={busy ? 'text-xs text-[var(--fm-text-muted)]' : 'sr-only'}>
  {busy ? t('ai.translating') : result ? t('ai.translationReady') : ''}
</p>
{#if errorCode}
  <p role="alert" class="text-xs text-[var(--fm-danger)]">
    {t('ai.translationError', { code: errorCode })}{errorHint ? ` ${t(errorHint)}` : ''}
  </p>
{/if}
{#if result}
  <div class="mt-3 border-t border-[var(--fm-border)] pt-3">
    {#if result.truncated}<p class="mb-2 text-xs text-[var(--fm-text-muted)]">{t('ai.translationTruncated')}</p>{/if}
    <div class="whitespace-pre-wrap" lang={result.language} dir="auto">{result.text}</div>
    <p class="mt-3 text-xs text-[var(--fm-text-muted)]">{t('ai.caution')}</p>
  </div>
{/if}

<ConfirmDialog open={confirm} title={t('ai.translationConfirmTitle')} description={t('ai.translationPrivacy')}
  confirmLabel={t('ai.translationConfirm')} variant="primary" onCancel={() => confirm = false} onConfirm={translate} />
