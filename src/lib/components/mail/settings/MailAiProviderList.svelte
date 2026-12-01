<script lang="ts">
  import { Ellipsis, Eye, Pencil, Star, Trash2 } from '@lucide/svelte';
  import { DropdownMenu, IconButton, focusRing } from '$lib/components/ui';
  import type { MailAiProviderSettings } from '$lib/domain/mail/ai';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  let {
    providers, defaultProviderId, draftDefaultProviderId, editable, pending,
    onEdit, onDefault, onDelete
  }: {
    providers: MailAiProviderSettings[];
    defaultProviderId: string | null;
    draftDefaultProviderId: string | null;
    editable: boolean;
    pending: boolean;
    onEdit: (provider: MailAiProviderSettings, trigger: HTMLElement | null) => void;
    onDefault: (provider: MailAiProviderSettings) => void;
    onDelete: (provider: MailAiProviderSettings, trigger: HTMLElement | null) => void;
  } = $props();

  const { t } = useLocale();

  function triggerFromMenu(event: MouseEvent): HTMLElement | null {
    return (event.currentTarget as HTMLElement).closest('.provider-actions')?.querySelector<HTMLElement>('.fm-menu-trigger') ?? null;
  }
</script>

<table aria-label={t('aiSettings.providers')}>
  <thead>
    <tr>
      <th scope="col">{t('aiSettings.providerName')}</th>
      <th scope="col" class="model-column">{t('aiSettings.model')}</th>
      <th scope="col" class="status-column">{t('aiSettings.providerStatus')}</th>
      <th scope="col" class="action-column"><span class="sr-only">{t('aiSettings.providerActions')}</span></th>
    </tr>
  </thead>
  <tbody>
    {#each providers as provider (provider.id)}
      <tr>
        <th scope="row">
          <div class="provider-name">
            <span>{provider.name}</span>
            {#if provider.id === defaultProviderId}<span class="default-label">{t('aiSettings.defaultLabel')}</span>{/if}
          </div>
          <span class="provider-subtext">{provider.model || '—'} · {t(provider.enabled ? 'settings.enabled' : 'settings.disabled')}</span>
        </th>
        <td class="model-column">{provider.model || '—'}</td>
        <td class="status-column">{t(provider.enabled ? 'settings.enabled' : 'settings.disabled')}</td>
        <td class="action-column">
          {#if editable}
            <DropdownMenu id={`ai-provider-actions-${provider.id}`} align="end" viewportAware showChevron={false}
              class="provider-actions"
              triggerClass="size-8 rounded-[var(--radius-md)] text-[var(--fm-text-secondary)] hover:bg-[var(--fm-surface-hover)]"
              triggerAriaLabel={t('aiSettings.providerActionsFor', { name: provider.name })}>
              {#snippet trigger()}<Ellipsis size={16} aria-hidden="true" />{/snippet}
              <button type="button" role="menuitem" class={`menu-item ${focusRing}`} disabled={pending} onclick={(event) => onEdit(provider, triggerFromMenu(event))}>
                <Pencil size={16} aria-hidden="true" />{t('aiSettings.editProvider')}
              </button>
              <button type="button" role="menuitem" class={`menu-item ${focusRing}`} disabled={pending || !provider.enabled || provider.id === draftDefaultProviderId} onclick={() => onDefault(provider)}>
                <Star size={16} aria-hidden="true" />{t('aiSettings.setDefault')}
              </button>
              <button type="button" role="menuitem" class={`menu-item danger ${focusRing}`} disabled={pending} onclick={(event) => onDelete(provider, triggerFromMenu(event))}>
                <Trash2 size={16} aria-hidden="true" />{t('aiSettings.deleteProvider')}
              </button>
            </DropdownMenu>
          {:else}
            <IconButton size="sm" ariaLabel={t('aiSettings.viewProviderFor', { name: provider.name })} disabled={pending}
              onclick={(event) => onEdit(provider, event.currentTarget as HTMLElement)}>
              <Eye size={16} aria-hidden="true" />
            </IconButton>
          {/if}
        </td>
      </tr>
    {/each}
  </tbody>
</table>

<style>
  table {
    width: 100%;
    table-layout: fixed;
    border-collapse: separate;
    border-spacing: 0;
    text-align: left;
    font-size: 14px;
    color: var(--fm-text-secondary);
  }
  th, td {
    padding: 8px 12px;
    border-bottom: 1px solid var(--fm-border);
    overflow-wrap: anywhere;
    vertical-align: middle;
  }
  thead th {
    background: var(--fm-surface-subtle);
    font-size: 12px;
    font-weight: 600;
  }
  thead th:first-child { border-top-left-radius: var(--radius-sm); }
  thead th:last-child { border-top-right-radius: var(--radius-sm); }
  tbody th { color: var(--fm-text); font-weight: 550; }
  .provider-name { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
  .provider-name > span { min-width: 0; }
  .default-label {
    padding: 1px 6px;
    border: 1px solid var(--fm-border);
    border-radius: var(--radius-sm);
    color: var(--fm-text-secondary);
    font-size: 11px;
    font-weight: 500;
  }
  .provider-subtext { display: none; }
  .status-column { width: 24%; }
  .action-column { width: 56px; padding: 4px; text-align: center; }
  .action-column :global(.fm-button) { display: inline-flex; }
  .menu-item {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    border-radius: var(--radius-sm);
    padding: 8px;
    color: var(--fm-text);
    text-align: left;
    font-size: 13px;
  }
  .menu-item :global(svg) { flex-shrink: 0; }
  .menu-item:hover:not(:disabled) { background: var(--fm-surface-hover); }
  .menu-item.danger { color: var(--fm-danger); }
  .menu-item:disabled { color: var(--fm-text-muted); cursor: default; }
  @media (max-width: 900px) { .menu-item { min-height: 44px; } }
  @media (max-width: 760px) {
    .model-column, .status-column { display: none; }
    .provider-subtext { display: block; margin-top: 2px; color: var(--fm-text-secondary); font-size: 12px; font-weight: 400; }
  }
</style>
