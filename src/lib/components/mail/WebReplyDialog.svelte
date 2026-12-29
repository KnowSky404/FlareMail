<script lang="ts">
  import { Button, Dialog } from '$lib/components/ui';
  import { useLocale } from '$lib/i18n/runtime.svelte';
  import type { WebReplyChoice, WebReplyPreview, ReplyCreateProof } from '$lib/client/web-authoritative-reply';
  let {choice,preview,recovery,error,busy,onChoose,onBack,onCreate,onClose,onLookup}: {
    choice:WebReplyChoice|null;preview:WebReplyPreview|null;recovery:ReplyCreateProof|null;error:string;busy:boolean;
    onChoose:(includeText:boolean)=>Promise<void>;onBack:()=>void;onCreate:()=>Promise<void>;onClose:()=>void;onLookup:(proof:ReplyCreateProof)=>Promise<void>;
  }=$props();
  const {t}=useLocale();
</script>
{#if preview}
  <Dialog open id="verified-reply-preview" title={t('compose.replyPreviewTitle')} description={t('compose.replyPreviewDescription')} size="lg" backdropClass="z-[100]" dismissible={!busy} closeOnBackdrop={!busy} onClose={onClose}>
    <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm [overflow-wrap:anywhere]">
      <dt class="text-[var(--fm-text-muted)]">{t('mail.from')}</dt><dd>{preview.draft.from.name} &lt;{preview.draft.from.email}&gt;</dd>
      <dt class="text-[var(--fm-text-muted)]">{t('mail.to')}</dt><dd>{preview.draft.to[0]?.name?`${preview.draft.to[0].name} <${preview.draft.to[0].email}>`:preview.draft.to[0]?.email}</dd>
    </dl>
    <h3 class="my-4 border-y border-[var(--fm-border)] py-3 font-semibold [overflow-wrap:anywhere]">{preview.draft.subject}</h3>
    {#if preview.includeText}<div class="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{preview.draft.body}</div>
    {:else}<p class="text-sm text-[var(--fm-text-muted)]">{t('compose.replyWithoutQuote')}</p>{/if}
    {#snippet footer()}
      <Button variant="outline" disabled={busy} onclick={onBack}>{t('compose.replyChangeQuote')}</Button>
      <Button variant="primary" disabled={busy} loading={busy} onclick={()=>void onCreate()}>{t('compose.replyCreateDraft')}</Button>
    {/snippet}
  </Dialog>
{:else if choice}
  <Dialog open id="verified-reply-choice" title={t('compose.replyQuoteTitle')} description={t('compose.replyQuoteDescription')} backdropClass="z-[100]" dismissible={!busy} closeOnBackdrop={!busy} onClose={onClose}>
    <p class="mb-3 text-sm font-medium [overflow-wrap:anywhere]">{choice.subject}</p>
    <p class="text-sm text-[var(--fm-text-muted)]">{t(choice.historical?'compose.replyHistorical':'compose.replyVerifiedSource')}</p>
    {#if error}<p class="mt-3 rounded-[var(--radius-md)] bg-[var(--fm-danger-soft)] p-2 text-sm text-[var(--fm-danger)]" role="alert">{error}</p>{/if}
    {#snippet footer()}
      <Button variant="outline" disabled={busy} onclick={()=>void onChoose(false)}>{t('compose.replyWithoutQuote')}</Button>
      <Button variant="primary" loading={busy} disabled={busy} onclick={()=>void onChoose(true)}>{t('compose.replyWithQuote')}</Button>
    {/snippet}
  </Dialog>
{:else if recovery}
  <Dialog open id="verified-reply-recovery" title={t('compose.replyPendingTitle')} description={t('compose.replyUnknown')} backdropClass="z-[100]" dismissible={!busy} closeOnBackdrop={!busy} onClose={onClose}>
    <p class="break-all text-xs text-[var(--fm-text-muted)]">{t('compose.realOperation')}: {recovery.operationId}</p>
    {#snippet footer()}
      <Button variant="outline" disabled={busy} onclick={onClose}>{t('common.close')}</Button>
      <Button variant="primary" loading={busy} disabled={busy} onclick={()=>void onLookup(recovery!)}>{t('compose.replyCheckDraft')}</Button>
    {/snippet}
  </Dialog>
{/if}
