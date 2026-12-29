<script lang="ts">
  import { Button, Dialog } from '$lib/components/ui';
  import { useLocale } from '$lib/i18n/runtime.svelte';
  import type { WebForwardPreview } from '$lib/client/web-typed-draft';
  let {preview,busy,onCreate,onClose}:{preview:WebForwardPreview|null;busy:boolean;onCreate:()=>Promise<void>;onClose:()=>void}=$props();
  const {t}=useLocale();
</script>
{#if preview}
  <Dialog open id="verified-forward-preview" title={t('compose.forwardPreviewTitle')} description={t('compose.forwardPreviewDescription')} size="lg" backdropClass="z-[100]" dismissible={!busy} closeOnBackdrop={!busy} onClose={onClose}>
    <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm [overflow-wrap:anywhere]">
      <dt class="text-[var(--fm-text-muted)]">{t('mail.from')}</dt><dd>{preview.choice.from.name} &lt;{preview.choice.from.email}&gt;</dd>
      <dt class="text-[var(--fm-text-muted)]">{t('mail.to')}</dt><dd>{t('compose.forwardChooseRecipients')}</dd>
    </dl>
    <h3 class="my-4 border-y border-[var(--fm-border)] py-3 font-semibold [overflow-wrap:anywhere]">{preview.subject}</h3>
    <div class="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{preview.body}</div>
    <p class="mt-4 rounded-[var(--radius-md)] bg-[var(--fm-surface-subtle)] p-3 text-sm text-[var(--fm-text-muted)]">{t('compose.forwardTextOnly')}</p>
    {#snippet footer()}
      <Button variant="outline" disabled={busy} onclick={onClose}>{t('common.cancel')}</Button>
      <Button variant="primary" disabled={busy} loading={busy} onclick={()=>void onCreate()}>{t('compose.forwardCreateDraft')}</Button>
    {/snippet}
  </Dialog>
{/if}
