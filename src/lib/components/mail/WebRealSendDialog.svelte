<script lang="ts">
  import { Button, Dialog } from '$lib/components/ui';
  import { useLocale } from '$lib/i18n/runtime.svelte';
  import type { MailAddress } from '$lib/domain/mail';
  import type { WebRealReview, WebSendResult, WebLookupProof } from '$lib/client/web-real-send';
  let {review,result,busy,onConfirm,onCancel,onCloseResult,onLookup}: {
    review:WebRealReview|null;result:WebSendResult|null;busy:boolean;
    onConfirm:()=>Promise<void>;onCancel:()=>void;onCloseResult:()=>void;onLookup:(proof:WebLookupProof)=>Promise<void>;
  }=$props();
  const {t}=useLocale();
  const addresses=(list:readonly MailAddress[])=>list.map(a=>a.name?`${a.name} <${a.email}>`:a.email).join(', ')||t('compose.realNone');
</script>
{#if review}
  <Dialog open={true} id="real-send-review" title={t('compose.realReviewTitle')} description={t('compose.realReviewDescription')} size="lg" backdropClass="z-[100]" initialFocus="#real-send-review-cancel" dismissible={!busy} closeOnBackdrop={!busy} onClose={onCancel}>
    <dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm [overflow-wrap:anywhere]">
      <dt class="text-[var(--fm-text-muted)]">{t('mail.from')}</dt><dd>{addresses([review.preview.from])}</dd>
      <dt class="text-[var(--fm-text-muted)]">{t('mail.to')}</dt><dd>{addresses(review.preview.to)}</dd>
      <dt class="text-[var(--fm-text-muted)]">{t('mail.cc')}</dt><dd>{addresses(review.preview.cc)}</dd>
      <dt class="text-[var(--fm-text-muted)]">{t('mail.bcc')}</dt><dd>{addresses(review.visibleBcc)}</dd>
      <dt class="text-[var(--fm-text-muted)]">Reply-To</dt><dd>{addresses(review.preview.replyTo)}</dd>
    </dl>
    <h3 class="mt-4 border-y border-[var(--fm-border)] py-3 font-semibold [overflow-wrap:anywhere]">{review.preview.subject}</h3>
    <div class="my-4 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{review.preview.text}</div>
    {#each review.preview.attachments as file (file.id)}
      <div class="flex flex-wrap justify-between gap-2 rounded border border-[var(--fm-border)] p-2 text-sm [overflow-wrap:anywhere]"><span>{file.filename}</span><span class="text-[var(--fm-text-muted)]">{file.contentType} · {file.size} B</span></div>
    {/each}
    {#snippet footer()}
      <Button id="real-send-review-cancel" variant="outline" disabled={busy} onclick={onCancel}>{t('common.cancel')}</Button>
      <Button variant="primary" loading={busy} disabled={busy} onclick={()=>void onConfirm()}>{t('compose.realConfirm')}</Button>
    {/snippet}
  </Dialog>
{:else if result}
  <Dialog open={true} id="real-send-result" title={t('compose.realReceiptTitle')} backdropClass="z-[100]" dismissible={!busy} closeOnBackdrop={!busy} onClose={onCloseResult}>
    <p class="text-sm" role="status">{t(result.kind==='lookup-only'?'compose.realUnknown':result.receipt.outcome==='accepted'?'compose.realAccepted':result.receipt.outcome==='rejected'?'compose.realRejected':'compose.realStopped')}</p>
    <p class="mt-3 break-all text-xs text-[var(--fm-text-muted)]">{t('compose.realOperation')}: {result.proof.operationId}</p>
    {#snippet footer()}
      <Button variant="outline" disabled={busy} onclick={onCloseResult}>{t('common.close')}</Button>
      {#if result.kind==='lookup-only'}<Button loading={busy} disabled={busy} onclick={()=>void onLookup(result!.proof)}>{t('compose.realCheckStatus')}</Button>{/if}
    {/snippet}
  </Dialog>
{/if}
