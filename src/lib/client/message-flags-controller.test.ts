import { describe, expect, test } from 'bun:test';
import type { MailMessage } from '$lib/domain/mail';
import { createEmptyWorkspaceViewState } from './mailbox-controller';
import { MessageFlagsController, ReadActivationController, beginReaderReturn, takeReaderReturn } from './message-flags-controller';

const message = { id: 'mail', source: 'workspace', folder: 'inbox', read: false, starred: false } as MailMessage;
const result = (read: boolean, starred: boolean) => ({
  message: { ...message, read, starred }, metrics: createEmptyWorkspaceViewState().metrics,
  metricsScope: { identityFilter: null }
});
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};

describe('message flags and reader activation', () => {
  const context = (overrides: Partial<Parameters<ReadActivationController['observe']>[0]> = {}) => ({
    generation: 1, scope: 'inbox:page:1', selectedId: message.id, urlId: message.id,
    message, eligible: true, foreground: true, ...overrides
  });
  const opening = { id: message.id, generation: 1, scope: 'inbox:page:1', source: message.source, folder: message.folder };

  test('standalone return is an exact single-use in-memory marker, never a new opening', () => {
    const marker = { href: 'https://example.test/?folder=inbox&message=mail', account: 'synthetic@example.test', id: 'mail' };
    const finish = beginReaderReturn(marker);
    expect(takeReaderReturn(marker.href, marker.account, marker.id)).toBe('resume');
    expect(takeReaderReturn(marker.href, marker.account, marker.id)).toBe('none');
    finish();
    const cancel = beginReaderReturn(marker);
    expect(takeReaderReturn(marker.href, 'another@example.test', marker.id)).toBe('mismatch');
    cancel();
    const canceled = beginReaderReturn(marker);
    canceled();
    expect(takeReaderReturn(marker.href, marker.account, marker.id)).toBe('none');
  });

  test('presentation alone never authorizes read; explicit opening is consumed once until actual leave', () => {
    const activation = new ReadActivationController();
    expect(activation.observe(context())).toBeNull();
    expect(activation.observe(context({ selectedId: 'next', message: { ...message, id: 'next' } }))).toBeNull();
    activation.open(opening);
    const claim = activation.observe(context())!;
    expect(claim).not.toBeNull();
    expect(activation.isCurrent(claim, context())).toBe(true);
    activation.suppress(message.id);
    expect(activation.isCurrent(claim, context())).toBe(false);
    activation.open(opening);
    expect(activation.observe(context())).toBeNull();
    expect(activation.observe(context({ foreground: false }))).toBeNull();
    expect(activation.observe(context())).toBeNull();
    activation.observe(context({ selectedId: null, urlId: null, message: null }));
    activation.open(opening);
    expect(activation.observe(context())).not.toBeNull();
    activation.observe(context({ selectedId: 'system-replacement', urlId: null, message: { ...message, id: 'system-replacement' } }));
    expect(activation.observe(context())).toBeNull();
  });

  test('waits for foreground and verified direct-link target without consuming a default or stale scoped row', () => {
    const activation = new ReadActivationController();
    activation.open({ id: message.id, generation: 1, scope: 'inbox:page:1', link: true });
    expect(activation.observe(context({ selectedId: null, message: { ...message, id: 'default-row' } }))).toBeNull();
    expect(activation.observe(context({ eligible: false }))).toBeNull();
    expect(activation.observe(context({ foreground: false }))).toBeNull();
    const claim = activation.observe(context())!;
    expect(claim).not.toBeNull();
    expect(activation.isCurrent(claim, context({ foreground: false }))).toBe(false);
    expect(activation.isCurrent(claim, context({ generation: 2 }))).toBe(false);
    expect(activation.isCurrent(claim, context({ scope: 'archive:page:1' }))).toBe(false);
    expect(activation.isCurrent(claim, context({ message: { ...message, source: 'inbound' } }))).toBe(false);
    activation.observe(context({ generation: 2 }));
    expect(activation.observe(context({ generation: 2 }))).toBeNull();
  });

  test('consumes an already-read opening and rejects typed or scope drift', () => {
    const activation = new ReadActivationController();
    activation.open(opening);
    expect(activation.observe(context({ message: { ...message, read: true } }))).toBeNull();
    expect(activation.observe(context())).toBeNull();
    activation.reset();
    activation.open(opening);
    expect(activation.observe(context({ message: { ...message, source: 'inbound' } }))).toBeNull();
    expect(activation.observe(context())).toBeNull();
    activation.open(opening);
    expect(activation.observe(context({ scope: 'new-filter' }))).toBeNull();
    expect(activation.observe(context())).toBeNull();
    activation.open({ ...opening, folder: 'sent' });
    expect(activation.observe(context({ message: { ...message, folder: 'sent' } }))).toBeNull();
  });

  test('a queued automatic read is rolled back silently when its opening is no longer valid', async () => {
    let visible = { ...message };
    const first = deferred<ReturnType<typeof result>>();
    const sent: string[] = [];
    const errors: unknown[] = [];
    const controller = new MessageFlagsController({
      onPatch: (_id, patch) => { visible = { ...visible, ...patch }; },
      onConfirmed: () => {}, onError: (error) => errors.push(error)
    });
    const star = controller.update(visible, { starred: true }, () => { sent.push('star'); return first.promise; });
    let allowed = true;
    const read = controller.update(visible, { read: true }, async () => { sent.push('read'); return result(true, true); }, () => allowed);
    allowed = false;
    first.resolve(result(false, true));
    expect(await star).toBe(true);
    expect(await read).toBe(false);
    expect(sent).toEqual(['star']);
    expect(visible).toMatchObject({ read: false, starred: true });
    expect(errors).toEqual([]);
    expect(controller.busy).toBe(false);
  });

  test('an overlay blocks a queued opening before its write or a different account can consume it', async () => {
    const activation = new ReadActivationController();
    activation.open(opening);
    const claim = activation.observe(context())!;
    const gate = deferred<ReturnType<typeof result>>();
    const sends: string[] = [];
    const controller = new MessageFlagsController({
      onPatch: () => {}, onConfirmed: () => {}, onError: () => {}
    });
    const earlier = controller.update(message, { starred: true }, () => {
      sends.push('star');
      return gate.promise;
    });
    let current = context();
    const read = controller.update(message, { read: true }, async () => {
      sends.push('read');
      return result(true, true);
    }, () => activation.isCurrent(claim, current));
    current = context({ foreground: false });
    gate.resolve(result(false, true));
    expect(await earlier).toBe(true);
    expect(await read).toBe(false);
    expect(sends).toEqual(['star']);
    expect(activation.isCurrent(claim, context({ scope: 'different-account' }))).toBe(false);
    expect(activation.observe(current)).toBeNull();
  });

  test('serializes writes and does not let a late read overwrite newer unread intent', async () => {
    let visible = { ...message };
    const sent: string[] = [];
    const first = deferred<ReturnType<typeof result>>();
    const controller = new MessageFlagsController({
      onPatch: (_id, patch) => { visible = { ...visible, ...patch }; }, onConfirmed: () => {}, onError: () => {}
    });
    const read = controller.update(visible, { read: true }, () => { sent.push('read'); return first.promise; });
    const unread = controller.update(visible, { read: false }, async () => { sent.push('unread'); return result(false, false); });
    await Promise.resolve();
    expect(sent).toEqual(['read']);
    expect(visible.read).toBe(false);
    first.resolve(result(true, false));
    await read;
    expect(visible.read).toBe(false);
    await unread;
    expect(sent).toEqual(['read', 'unread']);
    expect(visible.read).toBe(false);
    expect(controller.busy).toBe(false);
  });

  test('rolls back a failed read independently of a newer star and overlays stale pages', async () => {
    let visible = { ...message };
    const first = deferred<ReturnType<typeof result>>();
    const errors: unknown[] = [];
    const controller = new MessageFlagsController({
      onPatch: (_id, patch) => { visible = { ...visible, ...patch }; }, onConfirmed: () => {}, onError: (error) => errors.push(error)
    });
    const read = controller.update(visible, { read: true }, () => first.promise);
    const star = controller.update(visible, { starred: true }, async () => result(false, true));
    expect(controller.overlay(message)).toMatchObject({ read: true, starred: true });
    first.reject(new Error('offline'));
    expect(await read).toBe(false);
    expect(visible).toMatchObject({ read: false, starred: true });
    expect(await star).toBe(true);
    expect(errors).toHaveLength(1);
  });

  test('auth reset discards late confirmations and queued unsent writes', async () => {
    const first = deferred<ReturnType<typeof result>>();
    const confirmations: unknown[] = [];
    let sends = 0;
    const controller = new MessageFlagsController({ onPatch: () => {}, onConfirmed: (value) => confirmations.push(value), onError: () => {} });
    const read = controller.update(message, { read: true }, () => { sends++; return first.promise; });
    const star = controller.update(message, { starred: true }, async () => { sends++; return result(true, true); });
    await Promise.resolve();
    controller.reset();
    first.resolve(result(true, false));
    await Promise.all([read, star]);
    expect(sends).toBe(1);
    expect(confirmations).toEqual([]);
  });
});
