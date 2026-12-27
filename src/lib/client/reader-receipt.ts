import type { DeliveryDetail, DeliveryResultKind, DeliveryStatus, MailMessage } from '../domain/mail/types';
import type { MessageKey } from '../i18n';
import type { StatusTone } from '../components/ui/styles';

const statuses = {
  draft: ['mail.statusDraft', 'neutral'],
  queued: ['mail.statusQueued', 'warning'],
  submitting: ['mail.submissionPending', 'warning'],
  submitted: ['mail.statusSubmitted', 'neutral'],
  sent: ['mail.statusSent', 'neutral'],
  delivered: ['mail.statusDelivered', 'success'],
  delayed: ['mail.statusDelayed', 'warning'],
  bounced: ['mail.statusBounced', 'danger'],
  failed: ['mail.statusFailed', 'danger'],
  complained: ['mail.statusComplained', 'danger'],
  suppressed: ['mail.statusSuppressed', 'danger']
} as const satisfies Record<DeliveryStatus, [MessageKey, StatusTone]>;

const results = {
  accepted: 'mail.resultAccepted',
  queued: 'mail.resultQueued',
  temporary_failure: 'mail.resultTemporary',
  permanent_failure: 'mail.resultPermanent',
  rate_limited: 'mail.resultLimited'
} as const satisfies Record<DeliveryResultKind, MessageKey>;

type ReaderMessage = Pick<MailMessage, 'id' | 'folder' | 'source' | 'deliveryStatus' | 'deliveryResultKind'>;

// Display only. A submission event is recorded even on timeout or rejection.
// Neither event history nor the display fallback decides retry eligibility.
export function readerReceipt(message: ReaderMessage | null, detail: DeliveryDetail | null) {
  if (message?.folder !== 'sent' || message.source !== 'workspace') return null;
  const receipt = detail?.messageId === message.id ? detail : null;
  const result = receipt ? receipt.resultKind : message.deliveryResultKind;
  const status = receipt?.status ?? message.deliveryStatus ?? (result === 'accepted' ? 'submitted' : null);
  const [label, tone] = status && Object.hasOwn(statuses, status)
    ? statuses[status] : ['mail.noStatus', 'neutral'] as const;
  const resultLabel = result && Object.hasOwn(results, result) ? results[result] : null;
  return { status, label, tone, resultLabel, detail: receipt };
}

export type ReaderReceipt = ReturnType<typeof readerReceipt>;
