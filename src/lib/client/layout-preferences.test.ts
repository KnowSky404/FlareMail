import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_LAYOUT_PREFERENCES,
  clampListWidth,
  listWidthFromKeyboard,
  layoutPreferenceRange,
  normalizeLayoutPreferences,
  readLayoutPreferences,
  writeLayoutPreferences
} from './layout-preferences';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value)
  } as unknown as Storage;
}

describe('layout preferences', () => {
  test('normalizes corrupt and legacy values without throwing', () => {
    expect(normalizeLayoutPreferences({ sidebarCollapsed: 'yes', listWidth: 9999, density: 'unknown' })).toEqual({
      ...DEFAULT_LAYOUT_PREFERENCES,
      listWidth: 480
    });
    expect(readLayoutPreferences(memoryStorage())).toEqual(DEFAULT_LAYOUT_PREFERENCES);
  });

  test('persists only an explicit single-key opt-out alongside the existing display choices', () => {
    const storage = memoryStorage();
    const prefs = { ...DEFAULT_LAYOUT_PREFERENCES, listWidth: 284, singleKeyShortcuts: false };
    writeLayoutPreferences(prefs, storage);
    expect(readLayoutPreferences(storage)).toEqual(prefs);
    writeLayoutPreferences({ ...prefs, singleKeyShortcuts: true }, storage);
    expect(readLayoutPreferences(storage)).toEqual({ ...DEFAULT_LAYOUT_PREFERENCES, listWidth: 284 });
    expect(normalizeLayoutPreferences({ singleKeyShortcuts: 'false' })).toEqual(DEFAULT_LAYOUT_PREFERENCES);
  });

  test('clamps list width against the available content width', () => {
    expect(DEFAULT_LAYOUT_PREFERENCES.listWidth).toBe(384);
    expect(clampListWidth(200)).toBe(320);
    expect(clampListWidth(480, layoutPreferenceRange(900))).toBe(452);
    expect(layoutPreferenceRange(768)).toEqual({ min: 320, max: 320, fits: true });
    expect(layoutPreferenceRange(767).fits).toBe(false);
    expect(layoutPreferenceRange(727, true).fits).toBe(false);
    expect(layoutPreferenceRange(825, true).max).toBe(400);
    expect(listWidthFromKeyboard(480, 'ArrowLeft', layoutPreferenceRange(825, true))).toBe(384);
    expect(listWidthFromKeyboard(280, 'ArrowRight')).toBe(336);
  });

  test('keeps legacy widths on unrelated preference writes', () => {
    const storage = memoryStorage();
    for (const listWidth of [280, 306, 319, 440, 480]) {
      writeLayoutPreferences({ ...DEFAULT_LAYOUT_PREFERENCES, sidebarCollapsed: true, listWidth }, storage);
      expect(readLayoutPreferences(storage).listWidth).toBe(listWidth);
    }
  });

  test('supports keyboard resize, including resetting to the default width', () => {
    expect(listWidthFromKeyboard(360, 'ArrowRight')).toBe(376);
    expect(listWidthFromKeyboard(360, 'Home')).toBe(320);
    expect(listWidthFromKeyboard(360, 'End')).toBe(480);
    expect(listWidthFromKeyboard(420, 'Enter')).toBe(DEFAULT_LAYOUT_PREFERENCES.listWidth);
    expect(listWidthFromKeyboard(420, 'Escape')).toBeNull();
  });

  test('round trips versioned values through storage', () => {
    const storage = memoryStorage();
    writeLayoutPreferences({ version: 1, sidebarCollapsed: true, listWidth: 414, density: 'compact' }, storage);
    expect(readLayoutPreferences(storage)).toEqual({ version: 1, sidebarCollapsed: true, listWidth: 414, density: 'compact', readingLayout: 'list' });
  });
});


test('defaults to the Gmail-style list and preserves an explicit reading pane preference', () => {
  expect(DEFAULT_LAYOUT_PREFERENCES.readingLayout).toBe('list');
  expect(normalizeLayoutPreferences({ readingLayout: 'invalid' }).readingLayout).toBe('list');
  const storage = memoryStorage();
  writeLayoutPreferences({ ...DEFAULT_LAYOUT_PREFERENCES, readingLayout: 'split' }, storage);
  expect(readLayoutPreferences(storage).readingLayout).toBe('split');
});
