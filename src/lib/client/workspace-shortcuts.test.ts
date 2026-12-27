import { describe, expect, test } from 'bun:test';
import { WorkspaceShortcutController } from './workspace-shortcuts';

const context = { helpOpen: false, mobileDetailOpen: false, canReply: true, canReplyAll: true, canForward: true };
const key = (value: string, overrides: Partial<KeyboardEvent> = {}) => {
  let prevented = false;
  const event = {
    key: value,
    target: null,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    preventDefault: () => { prevented = true; },
    ...overrides
  } as unknown as KeyboardEvent;
  return { event, prevented: () => prevented };
};

describe('WorkspaceShortcutController', () => {
  test('maps task shortcuts and guards contextual actions', () => {
    const controller = new WorkspaceShortcutController();
    expect(controller.handle(key('/').event, context)).toBe('focus-search');
    expect(controller.handle(key('r').event, { ...context, canReply: false })).toBeNull();
    expect(controller.handle(key('a').event, context)).toBe('reply-all');
    expect(controller.handle(key('a').event, { ...context, canReplyAll: false })).toBeNull();
    expect(controller.handle(key('Escape').event, { ...context, helpOpen: true })).toBe('close-help');
    controller.dispose();
  });

  test('maps a g prefix to folder navigation', () => {
    const controller = new WorkspaceShortcutController();
    const prefix = key('g');
    expect(controller.handle(prefix.event, context)).toBeNull();
    expect(controller.handle(key('s').event, context)).toBe('folder-sent');
    expect(prefix.prevented()).toBe(true);
    controller.dispose();
  });

  test('cancels a pending folder sequence and remains usable after reset', () => {
    const controller = new WorkspaceShortcutController();
    controller.handle(key('g').event, context);
    controller.reset();
    expect(controller.handle(key('s').event, context)).toBeNull();
    controller.handle(key('g').event, context);
    expect(controller.handle(key('d').event, context)).toBe('folder-drafts');
    controller.dispose();
  });

  test('leaves unavailable and disabled actions to the browser, including help and prefixes', () => {
    const controller = new WorkspaceShortcutController();
    for (const value of ['/', '?', 'g', 'i', 'j', 'k', 'a', 'r', 'f', 'c']) {
      const input = key(value);
      expect(controller.handle(input.event, { ...context, enabled: false })).toBeNull();
      expect(input.prevented()).toBe(false);
    }
    expect(controller.handle(key('Escape').event, { ...context, enabled: false, mobileDetailOpen: true })).toBe('close-mobile-detail');
    for (const value of ['/', 'j', 'k']) {
      const input = key(value);
      expect(controller.handle(input.event, { ...context, canMove: false, canSearch: false })).toBeNull();
      expect(input.prevented()).toBe(false);
    }
    const reader = { ...context, readerOnly: true };
    for (const value of ['/', '?', 'c', 'g', 's']) expect(controller.handle(key(value).event, reader)).toBeNull();
    expect(controller.handle(key('r').event, reader)).toBe('reply');
    expect(controller.handle(key('j').event, reader)).toBe('next-message');
  });

  test('interrupts a prefix on unrelated, consumed, modified, repeated and IME keys', () => {
    const controller = new WorkspaceShortcutController();
    for (const props of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { shiftKey: true },
      { repeat: true }, { isComposing: true }, { keyCode: 229 }, { defaultPrevented: true }, { key: 'x' }]) {
      controller.handle(key('g').event, context);
      const input = key('s', props);
      expect(controller.handle(input.event, context)).toBeNull();
      expect(input.prevented()).toBe(false);
      expect(controller.handle(key('i').event, context)).toBeNull();
    }
    expect(controller.handle(key('?', { shiftKey: true }).event, context)).toBe('open-help');
  });
});
