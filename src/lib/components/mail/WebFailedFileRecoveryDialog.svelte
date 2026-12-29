<script lang="ts">
  import { Button,Dialog } from '$lib/components/ui';
  import { formatNumber } from '$lib/i18n';
  import { useLocale } from '$lib/i18n/runtime.svelte';
  import type { WebFailedFileRecovery,WebTypedDraftProof } from '$lib/client/web-typed-draft';

  let {selection,pending,selectedId,busy,error,onSelect,onCancelChoice,onConfirm,onRefresh,onLookup,onOpen,onClose}:{
    selection:WebFailedFileRecovery|null;pending:WebTypedDraftProof|null;selectedId:string|null;busy:boolean;error:string;
    onSelect:(id:string)=>void;onCancelChoice:()=>void;onConfirm:()=>Promise<void>;onRefresh:()=>Promise<void>;
    onLookup:()=>Promise<void>;onOpen:()=>Promise<void>;onClose:()=>void;
  }=$props();
  const i18n=useLocale(),{t}=i18n;
  const selected=$derived(selection?.failed.find(file=>file.id===selectedId));
</script>
{#if selection||pending}
  <Dialog open id="failed-file-recovery" title={t('compose.failedRecoveryTitle')} description={t('compose.failedRecoveryDescription')}
    size="md" backdropClass="z-[100]" dismissible={!busy} closeOnBackdrop={!busy} onClose={onClose}>
    <div class="grid gap-3 text-sm">
      {#if pending}
        <p role="status" class="rounded-[var(--radius-md)] border border-[var(--fm-border)] bg-[var(--fm-surface-subtle)] p-3 text-[var(--fm-warning)]">{t('compose.failedRecoveryPending')}</p>
      {:else if selection}
        <p class="text-[var(--fm-text-secondary)]">{t('compose.failedRecoveryReadyCount',{count:formatNumber(selection.readyCount,i18n.locale)})}</p>
        {#if selection.status==='uploading'}
          <p role="status" class="rounded-[var(--radius-md)] bg-[var(--fm-surface-subtle)] p-3 text-[var(--fm-text-secondary)]">{t('compose.failedRecoveryUploading')}</p>
        {:else if selection.status==='clear'}
          <p role="status" class="rounded-[var(--radius-md)] bg-[var(--fm-surface-subtle)] p-3 text-[var(--fm-text-secondary)]">{t('compose.failedRecoveryClear')}</p>
        {:else}
          <ul class="grid gap-2" aria-label={t('compose.failedRecoveryList')}>
            {#each selection.failed as file (file.id)}
              <li class="flex min-w-0 flex-wrap items-center gap-2 rounded-[var(--radius-md)] border border-[var(--fm-border)] px-3 py-2">
                <div class="min-w-0 flex-1">
                  <p class="font-medium [overflow-wrap:anywhere]">{file.filename}</p>
                  <p class="text-xs text-[var(--fm-text-muted)]">{formatNumber(file.size,i18n.locale)} B · {t('compose.failed')}</p>
                </div>
                <Button variant="outline" size="sm" disabled={busy||!!selectedId}
                  ariaLabel={t('compose.failedRecoveryChooseName',{filename:file.filename})} onclick={()=>onSelect(file.id)}>{t('compose.failedRecoveryChoose')}</Button>
              </li>
            {/each}
          </ul>
          {#if selected}
            <div class="grid gap-2 rounded-[var(--radius-md)] border border-[var(--fm-border)] bg-[var(--fm-surface-subtle)] p-3">
              <p class="font-medium [overflow-wrap:anywhere]">{selected.filename}</p>
              <p class="text-[var(--fm-text-secondary)]">{t('compose.failedRecoveryConfirmText')}</p>
              <div class="flex flex-wrap justify-end gap-2">
                <Button variant="ghost" size="sm" disabled={busy} onclick={onCancelChoice}>{t('common.cancel')}</Button>
                <Button variant="danger" size="sm" disabled={busy} loading={busy} onclick={()=>void onConfirm()}>{t('compose.failedRecoveryConfirm')}</Button>
              </div>
            </div>
          {/if}
        {/if}
      {/if}
      {#if error}<p role="alert" class="text-[var(--fm-danger)]">{error}</p>{/if}
    </div>
    {#snippet footer()}
      <Button variant="outline" disabled={busy} onclick={onClose}>{t('common.close')}</Button>
      {#if pending}
        <Button variant="primary" disabled={busy} loading={busy} onclick={()=>void onLookup()}>{t('compose.failedRecoveryCheck')}</Button>
      {:else if selection?.status==='clear'}
        <Button variant="outline" disabled={busy} onclick={()=>void onRefresh()}>{t('compose.failedRecoveryRefresh')}</Button>
        <Button variant="primary" disabled={busy} loading={busy} onclick={()=>void onOpen()}>{t('compose.failedRecoveryOpen')}</Button>
      {:else}
        <Button variant="outline" disabled={busy||!!selectedId} loading={busy} onclick={()=>void onRefresh()}>{t('compose.failedRecoveryRefresh')}</Button>
      {/if}
    {/snippet}
  </Dialog>
{/if}
