<script lang="ts">
  import { Download, File, FileArchive, FileImage, FileText, LoaderCircle } from '@lucide/svelte';
  import { attachmentHref } from '$lib/client/attachment-href';
  import type { MailAttachmentSummary, MailMessage } from '$lib/domain/mail';
  import { formatNumber } from '$lib/i18n';
  import { useLocale } from '$lib/i18n/runtime.svelte';

  let {
    message,
    attachments = [],
    loading = false,
    error = '',
    emptyLabel
  }: {
    message: MailMessage;
    attachments?: MailAttachmentSummary[];
    loading?: boolean;
    error?: string;
    emptyLabel?: string;
  } = $props();

  const headingId = $props.id();
  const i18n = useLocale();
  const { t } = i18n;

  const formatBytes = (value: number) => {
    if (value < 1024) return `${formatNumber(value, i18n.locale)} B`;
    if (value < 1024 * 1024) return `${formatNumber(value / 1024, i18n.locale, { maximumFractionDigits: 1 })} KB`;
    return `${formatNumber(value / (1024 * 1024), i18n.locale, { maximumFractionDigits: 1 })} MB`;
  };

  const iconFor = (contentType: string) => {
    if (contentType.startsWith('image/')) return FileImage;
    if (contentType.includes('pdf') || contentType.startsWith('text/')) return FileText;
    if (contentType.includes('zip') || contentType.includes('archive') || contentType.includes('compressed')) return FileArchive;
    return File;
  };
</script>

<section aria-labelledby={headingId} class="attachments border-t border-[var(--fm-border)] pt-5">
  <div class="flex items-center justify-between gap-3">
    <h2 id={headingId} class="text-sm font-semibold text-[var(--fm-text)]">{t('mail.attachments')} <span class="font-normal text-[var(--fm-text-muted)]">({formatNumber(attachments.length, i18n.locale)})</span></h2>
    {#if loading}<span class="inline-flex items-center gap-1 text-xs text-[var(--fm-text-muted)]" role="status"><LoaderCircle class="size-3.5 animate-spin" aria-hidden="true" />{t('common.loading')}</span>{/if}
  </div>
  {#if error}
    <p class="mt-3 rounded-[var(--radius-md)] border border-[var(--fm-danger)]/35 bg-[var(--fm-danger-soft)] px-3 py-2 text-xs text-[var(--fm-danger)]" role="alert">{error}</p>
  {:else if loading && attachments.length === 0}
    <p class="mt-3 text-xs text-[var(--fm-text-muted)]">{t('mail.loadingAttachmentSummary')}</p>
  {:else if attachments.length === 0}
    <p class="mt-3 text-xs text-[var(--fm-text-muted)]">{emptyLabel ?? t('mail.noAttachments')}</p>
  {:else}
    <ul class="mt-3 grid grid-cols-1 gap-2" aria-label={t('mail.attachmentList')}>
      {#each attachments as attachment, index (`${message.id}:${attachment.id ?? ""}:${index}`)}
        {@const AttachmentIcon = iconFor(attachment.contentType)}
        {@const href = attachmentHref(message, attachment)}
        <li class="file grid min-w-0 items-center gap-x-3 gap-y-1 rounded-[var(--radius-md)] border border-[var(--fm-border)] bg-[var(--fm-surface-subtle)] px-3 py-2">
          <span class="grid size-9 shrink-0 place-items-center rounded-[var(--radius-md)] bg-[var(--fm-surface)] text-[var(--fm-primary)]" aria-hidden="true"><AttachmentIcon class="size-4" /></span>
          <div class="min-w-0">
            <p class="whitespace-pre-wrap text-sm font-medium text-[var(--fm-text)]"><bdi>{attachment.filename}</bdi></p>
            <p id={`${headingId}-meta-${index}`} class="mt-0.5 text-[13px] leading-5 text-[var(--fm-text-muted)]"><bdi>{attachment.contentType}</bdi> · {formatBytes(attachment.size)}{attachment.inline ? ` · ${t('mail.inlineResource')}` : ''}</p>
          </div>
          {#if href}
            <a class="action inline-flex min-h-11 min-w-11 items-center justify-center gap-2 text-sm font-medium rounded-[var(--radius-md)] text-[var(--fm-primary)] hover:bg-[var(--fm-primary-soft)]" {href} aria-describedby={`${headingId}-meta-${index}`} download={attachment.filename} rel="noopener noreferrer" aria-label={t('mail.downloadAttachmentWithName', { filename: attachment.filename })} title={t('mail.downloadAttachment')}>
              <Download class="size-4" aria-hidden="true" />
              <span>{t('mail.downloadAttachment')}</span>
            </a>
          {:else}
            <span class="action text-[13px] text-[var(--fm-text-muted)]">{t('mail.downloadUnavailable')}</span>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .attachments {
    container: attachments / inline-size;
    overflow-wrap: anywhere;
  }

  .file {
    grid-template-columns: auto minmax(0, 1fr) auto;
  }

  a.action span {
    display: none;
  }

  @container attachments (width < 360px) {
    .file {
      grid-template-columns: auto minmax(0, 1fr);
    }

    .action {
      grid-column: 1 / -1;
      text-align: center;
    }

    a.action span {
      display: inline;
    }
  }
</style>
