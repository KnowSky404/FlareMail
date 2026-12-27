import { describe, expect, test } from 'bun:test';
import type { DeliveryDetail, DeliveryStatus } from '../domain/mail/types';
import { readerReceipt } from './reader-receipt';

const sent = { id: 'current', folder: 'sent', source: 'workspace' } as const;
const receipt: DeliveryDetail = {
  messageId: sent.id, status: null, resultKind: null, lastEvent: 'submission',
  lastEventAt: null, provider: null, events: []
};

describe('reader receipt presentation', () => {
  test('only confirmed acceptance fills a missing status, never a submission or engagement event', () => {
    expect(readerReceipt(sent, null)?.label).toBe('mail.noStatus');
    for (const lastEvent of ['submission', 'email.clicked', 'email.opened', 'email.delivered']) {
      expect(readerReceipt(sent, { ...receipt, lastEvent })?.status).toBeNull();
    }
    expect(readerReceipt(sent, { ...receipt, resultKind: 'accepted' })?.status).toBe('submitted');
    expect(readerReceipt({ ...sent, deliveryResultKind: 'accepted' }, null)?.status).toBe('submitted');
    for (const resultKind of ['queued', 'temporary_failure', 'permanent_failure', 'rate_limited'] as const) {
      const display = readerReceipt(sent, { ...receipt, resultKind });
      expect(display?.status).toBeNull();
      expect(display?.resultLabel).toBeTruthy();
    }
  });

  test('uses the current receipt first, then the row, independently of submission results', () => {
    const statuses: DeliveryStatus[] = ['queued', 'submitting', 'submitted', 'sent', 'delivered', 'delayed',
      'bounced', 'failed', 'suppressed', 'complained'];
    for (const status of statuses) {
      const display = readerReceipt({ ...sent, deliveryStatus: 'submitted' }, { ...receipt, status, resultKind: 'accepted' });
      expect(display?.status).toBe(status);
      expect(display?.tone === 'success').toBe(status === 'delivered');
      expect(readerReceipt({ ...sent, deliveryStatus: status }, { ...receipt, resultKind: 'accepted' })?.status).toBe(status);
    }
    expect(readerReceipt(sent, { ...receipt, status: 'submitting', resultKind: 'temporary_failure' })?.label)
      .toBe('mail.submissionPending');
  });

  test('never borrows a different message’s receipt or projects onto a draft or inbox reader', () => {
    const other = { ...receipt, messageId: 'other', status: 'delivered' as const, resultKind: 'accepted' as const };
    expect(readerReceipt(sent, other)).toMatchObject({ detail: null, status: null, resultLabel: null });
    expect(readerReceipt({ ...sent, folder: 'drafts' }, receipt)).toBeNull();
    expect(readerReceipt({ ...sent, folder: 'inbox' }, receipt)).toBeNull();
    expect(readerReceipt({ ...sent, source: 'inbound' }, receipt)).toBeNull();
  });
});
