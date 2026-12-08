<script lang="ts">
  import { untrack } from 'svelte';
  import { requestJson } from '$lib/client/api';
  import Button from '$lib/components/ui/Button.svelte';
  import { d1FreeLimits, d1StorageLimit, r2StandardIncludedBytes, usageLevel, type CloudflarePlanMode, type CloudflareUsage } from '$lib/domain/cloudflare-usage';
  import { formatDate, formatNumber } from '$lib/i18n';
  import { useLocale } from '$lib/i18n/runtime.svelte';
  import SettingsSection from './SettingsSection.svelte';

  let { disabled = false, onOpenTrash }: { disabled?: boolean; onOpenTrash: () => void } = $props();
  const i18n = useLocale();
  const { t } = i18n;
  const endpoint = '/api/workspace/cloudflare-usage';

  let usage = $state<CloudflareUsage | null>(null);
  let mode = $state<CloudflarePlanMode>('auto');
  let busy = $state(false);
  let error = $state<'load' | 'save' | null>(null);
  let request: AbortController | undefined;

  const storageLimit = $derived(usage?.plan ? d1StorageLimit[usage.plan] : null);
  const dailyLimits = $derived(usage?.plan === 'free' ? d1FreeLimits : null);
  const account = $derived(usage?.d1Account);
  const storageLevel = $derived(storageLimit && usage?.d1Bytes != null ? usageLevel(usage.d1Bytes, storageLimit) : 'normal');
  const dailyLevel = $derived(dailyLimits && account
    ? usageLevel(Math.max(account.reads / dailyLimits.reads, account.writes / dailyLimits.writes), 1)
    : 'normal');

  $effect(() => {
    if (!disabled) untrack(() => void update());
    return () => request?.abort();
  });

  async function update(nextMode?: CloudflarePlanMode) {
    if (disabled) return;
    request?.abort();
    const controller = new AbortController();
    request = controller;
    busy = true;
    error = null;
    try {
      const result = await requestJson<CloudflareUsage>(endpoint, {
        ...(nextMode === undefined ? {} : { method: 'PATCH', body: JSON.stringify({ mode: nextMode }) }),
        signal: controller.signal
      });
      if (controller.signal.aborted) return;
      usage = result;
      mode = result.mode;
    } catch {
      if (!controller.signal.aborted) error = nextMode === undefined ? 'load' : 'save';
    } finally {
      if (request === controller) busy = false;
    }
  }

  function bytes(value: number) {
    if (value === 0) return '0 B';
    if (value < 1_000) return `${formatNumber(value, i18n.locale)} B`;
    const [size, unit] = value >= 1e9 ? [1e9, 'GB'] : value >= 1e6 ? [1e6, 'MB'] : [1e3, 'KB'];
    return `${formatNumber(value / Number(size), i18n.locale, { maximumFractionDigits: 2 })} ${unit}`;
  }

  function time(value: string) {
    return formatDate(value, i18n.locale, { timeZone: 'UTC', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
</script>

{#snippet metric(label: string, used: number | null, limit: number | null, storage = false)}
  {@const level = used !== null && limit !== null ? usageLevel(used, limit) : 'normal'}
  <div class="cloudflare-usage-metric" data-level={level}>
    <dt>{label}</dt>
    <dd>
      {#if used !== null}
        <span>{storage ? bytes(used) : formatNumber(used, i18n.locale)}</span>
        {#if limit !== null}
          <span> / {storage ? bytes(limit) : formatNumber(limit, i18n.locale)}</span>
          <span> · {formatNumber(Math.floor(used / limit * 100), i18n.locale)}%</span>
          {#if level !== 'normal'}<strong> · {t(`cloudflareUsage.${level}`)}</strong>{/if}
          <progress aria-label={label} max={limit} value={Math.min(used, limit)}></progress>
        {/if}
      {:else}
        <span>{t('cloudflareUsage.unavailable')}</span>
      {/if}
    </dd>
  </div>
{/snippet}

<SettingsSection id="settings-cloudflare-usage" title={t('cloudflareUsage.title')} open>
  {#snippet actions()}
    <Button variant="ghost" size="sm" disabled={disabled || busy} onclick={() => void update()}>{t('cloudflareUsage.refresh')}</Button>
  {/snippet}

  {#if error}
    <p class="usage-error" role="alert">{t(error === 'load' ? 'cloudflareUsage.loadError' : 'cloudflareUsage.saveError')}</p>
  {/if}
  {#if !usage}
    {#if busy}<p role="status">{t('cloudflareUsage.loading')}</p>{/if}
  {:else}
    <div class="usage-panel" aria-busy={busy}>
      <div class="usage-controls">
        <form onsubmit={(event) => { event.preventDefault(); void update(mode); }}>
          <label for="cloudflare-workers-plan">{t('cloudflareUsage.plan')}</label>
          <select id="cloudflare-workers-plan" bind:value={mode} disabled={disabled || busy}>
            <option value="auto">{t('cloudflareUsage.auto')}</option>
            <option value="free">Workers Free</option>
            <option value="paid">Workers Paid</option>
          </select>
          <Button type="submit" variant="outline" size="sm" disabled={disabled || busy || mode === usage.mode}>{t('cloudflareUsage.save')}</Button>
        </form>
        {#if usage.mode === 'auto'}
          <p class="usage-note">
            {usage.plan
              ? t(usage.plan === 'free' ? 'cloudflareUsage.detectedFree' : 'cloudflareUsage.detectedPaid')
              : t('cloudflareUsage.unknownPlan')}
          </p>
        {/if}
      </div>

      <div class="usage-group">
        <h4>D1</h4>
        <dl>
          {@render metric(t('cloudflareUsage.databaseSize'), usage.d1Bytes, storageLimit, true)}
          {@render metric(t('cloudflareUsage.accountReads'), account?.reads ?? null, dailyLimits?.reads ?? null)}
          {@render metric(t('cloudflareUsage.accountWrites'), account?.writes ?? null, dailyLimits?.writes ?? null)}
        </dl>
        {#if usage.d1Database}
          <p class="usage-note">{t('cloudflareUsage.projectRows', {
            reads: formatNumber(usage.d1Database.reads, i18n.locale),
            writes: formatNumber(usage.d1Database.writes, i18n.locale)
          })}</p>
        {/if}
        {#if usage.analytics !== 'available'}
          <p class="usage-note">{t(usage.analytics === 'unconfigured' ? 'cloudflareUsage.analyticsSetup' : 'cloudflareUsage.analyticsUnavailable')}</p>
        {/if}
        {#if usage.plan === 'free'}
          <p class="usage-note">{t('cloudflareUsage.freeDetails', { reset: time(usage.resetsAt) })}</p>
        {:else if usage.plan === 'paid'}
          <p class="usage-note">{t('cloudflareUsage.paidDetails')}</p>
        {/if}
        {#if dailyLevel !== 'normal'}
          <p class="usage-warning" data-level={dailyLevel}>{t(dailyLevel === 'limit' ? 'cloudflareUsage.dailyLimit' : 'cloudflareUsage.dailyWarning', { reset: time(usage.resetsAt) })}</p>
        {/if}
      </div>

      <div class="usage-group">
        <h4>R2</h4>
        {#if usage.r2}
          <p>
            {t('cloudflareUsage.bucketSize')} ·
            {usage.r2.partial ? t('cloudflareUsage.atLeast', { size: bytes(usage.r2.bytes) }) : bytes(usage.r2.bytes)}
          </p>
          {#if usage.r2.source === 'analytics'}
            <p class="usage-note">{t('cloudflareUsage.sampleTime', { time: time(usage.r2.measuredAt) })}</p>
          {/if}
          {#if usage.r2.bytes >= r2StandardIncludedBytes * 0.8}
            <p class="usage-warning" data-level="warning">{t('cloudflareUsage.r2Warning')}</p>
          {/if}
        {:else}
          <p>{t('cloudflareUsage.unavailable')}</p>
        {/if}
        <p class="usage-note">{t('cloudflareUsage.r2Costs')}</p>
      </div>

      <div class="usage-footer">
        {#if storageLevel !== 'normal'}
          <p class="usage-warning" data-level={storageLevel}>{t('cloudflareUsage.storageWarning')}</p>
        {/if}
        <Button variant="outline" size="sm" {disabled} onclick={onOpenTrash}>{t('cloudflareUsage.openTrash')}</Button>
        <p class="usage-note">{t('cloudflareUsage.checkedAt', { time: time(usage.checkedAt) })}</p>
      </div>
    </div>
  {/if}
</SettingsSection>

<style>
  .usage-panel, .usage-group, .usage-controls, .usage-footer { display: grid; gap: .5rem; min-width: 0; }
  .usage-panel { gap: 1rem; }
  form { display: flex; align-items: center; flex-wrap: wrap; gap: .5rem; }
  form label, h4, dt { font-weight: 600; }
  select {
    min-height: 36px;
    padding: .25rem .5rem;
    border: 1px solid var(--fm-border);
    border-radius: var(--radius-sm);
    background: var(--fm-surface);
    color: var(--fm-text);
  }
  select:focus-visible { outline: 2px solid var(--fm-primary); outline-offset: 2px; }
  dl { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr)); gap: .75rem; }
  h4, p, dl, dd { margin: 0; }
  .usage-panel, .usage-error { font-size: .875rem; }
  .usage-note { color: var(--fm-text-muted); font-size: .8125rem; }
  .usage-footer { justify-items: start; }
  .cloudflare-usage-metric { display: grid; align-content: start; gap: .1875rem; }
  progress { display: block; width: 100%; height: .5rem; margin-top: .375rem; accent-color: var(--fm-primary); }
  [data-level="warning"] strong, .usage-warning[data-level="warning"] { color: var(--fm-warning); }
  [data-level="warning"] progress { accent-color: var(--fm-warning); }
  [data-level="critical"] strong, [data-level="limit"] strong,
  .usage-warning[data-level="critical"], .usage-warning[data-level="limit"], .usage-error { color: var(--fm-danger); }
  [data-level="critical"] progress, [data-level="limit"] progress { accent-color: var(--fm-danger); }
</style>
