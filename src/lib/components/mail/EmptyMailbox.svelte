<script lang="ts">
  import { AlertCircle, Inbox, SearchX } from '@lucide/svelte';
  import { Button } from '$lib/components/ui';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  let {
    title,
    description,
    failed = false,
    onClear,
    onRefresh
  }: {
    title?: string;
    description?: string;
    failed?: boolean;
    onClear?: () => void;
    onRefresh?: () => void | Promise<void>;
  } = $props();
  const { t } = useLocale();
  const heading = $derived(title ?? t('mail.noMail'));
  const copy = $derived(description ?? t('mail.newMailHint'));

</script>

<div class="grid min-h-56 place-items-center px-5 py-8 text-center">
  <div class="grid max-w-sm justify-items-center">
    <div class="mb-3 grid size-11 place-items-center rounded-full bg-[var(--fm-surface-subtle)] text-[var(--fm-text-muted)]">
      {#if failed}
        <AlertCircle class="size-5 text-[var(--fm-danger)]" aria-hidden="true" />
      {:else if onClear}
        <SearchX class="size-5" aria-hidden="true" />
      {:else}
        <Inbox class="size-5" aria-hidden="true" />
      {/if}
    </div>
    <div role={failed ? 'alert' : 'status'}>
      <h2 class="text-base font-semibold text-[var(--fm-text)]">{heading}</h2>
      <p class="mt-1 text-sm leading-5 text-[var(--fm-text-secondary)]">{copy}</p>
    </div>
    {#if onClear}
      <Button variant="secondary" size="sm" class="mt-4" onclick={onClear}>{t('mail.clearSearchAndFilters')}</Button>
    {:else if onRefresh}
      <Button variant="secondary" size="sm" class="mt-4" onclick={() => onRefresh?.()}>{failed ? t('mail.retry') : t('mail.refreshList')}</Button>
    {/if}
  </div>
</div>
