<script lang="ts">
  import { limitWorkspaceSearchQuery } from '$lib/client/workspace-url-controller';
  import BrandMark from '$lib/components/shell/BrandMark.svelte';
  import { Button } from '$lib/components/ui';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  let { url }: { url: URL } = $props();
  const { t } = useLocale();
  // Preserve the mailbox boundary but never reopen an old selection.
  const scopeKeys = ['folder', 'identity', 'label', 'category', 'filter', 'status'];
  const scope = $derived.by(() => {
    const params = new URLSearchParams();
    for (const key of scopeKeys) {
      const value = url.searchParams.get(key);
      if (value) params.set(key, value);
    }
    return params;
  });
</script>

<main class="grid h-dvh place-items-center overflow-y-auto bg-[var(--fm-canvas)] p-4">
  <section class="w-full min-w-0 max-w-md rounded-[var(--radius-lg)] border border-[var(--fm-border)] bg-[var(--fm-surface)] p-6" aria-labelledby="search-title">
    <BrandMark />
    <h1 class="mt-6 text-xl font-semibold" id="search-title">{t('mail.invalidSearch')}</h1>
    <p class="mt-2 text-sm text-[var(--fm-text-secondary)]" id="search-help">{t('mail.invalidSearchHelp')}</p>
    <form class="mt-5 grid gap-2" method="get" action="/" data-sveltekit-reload>
      {#each [...scope] as [name, value] (name)}
        <input type="hidden" {name} {value} />
      {/each}
      <label for="search-recovery" class="text-sm font-medium">{t('mail.search')}</label>
      <input id="search-recovery" type="search" class="fm-field min-h-11 min-w-0" name="q" autocomplete="off"
        aria-describedby="search-help" value={limitWorkspaceSearchQuery(url.searchParams.get('q') ?? '')} />
      <div class="mt-2 flex flex-wrap items-center justify-end gap-3">
        <a class="inline-flex min-h-11 items-center px-2 text-sm text-[var(--fm-primary)] hover:underline" href={`/?${scope}`} data-sveltekit-reload>{t('mail.clearSearch')}</a>
        <Button type="submit">{t('common.search')}</Button>
      </div>
    </form>
  </section>
</main>
