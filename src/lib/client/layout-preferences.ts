export type ReadingLayout = 'list' | 'split';

export type DisplayDensity = 'comfortable' | 'compact';

export type LayoutPreferences = {
  version: 1;
  sidebarCollapsed: boolean;
  listWidth: number;
  density: DisplayDensity;
  readingLayout?: ReadingLayout;
  singleKeyShortcuts?: boolean;
};

export const LAYOUT_PREFERENCES_KEY = 'flaremail-layout-v1';
export const DEFAULT_LAYOUT_PREFERENCES: LayoutPreferences = {
  version: 1,
  sidebarCollapsed: false,
  listWidth: 384,
  density: 'comfortable',
  readingLayout: 'list'
};

// Keep old values intact in storage. Layout constraints apply only on screen.
const LEGACY_MIN_WIDTH = 280;
const MIN_LIST_WIDTH = 320;
const MAX_LIST_WIDTH = 480;
const SPLITTER_WIDTH = 8;

export function layoutPreferenceRange(availableWidth = Infinity, rail = false) {
  const room = Math.floor(availableWidth) - SPLITTER_WIDTH - (rail ? 400 : 440);
  return {
    min: MIN_LIST_WIDTH,
    max: Math.max(MIN_LIST_WIDTH, Math.min(rail ? 400 : MAX_LIST_WIDTH, room)),
    fits: room >= MIN_LIST_WIDTH
  };
}

export function clampListWidth(value: number, range: { min: number; max: number } = layoutPreferenceRange()) {
  const width = Number.isFinite(value) ? Math.round(value) : DEFAULT_LAYOUT_PREFERENCES.listWidth;
  return Math.min(range.max, Math.max(range.min, width));
}

export function listWidthFromKeyboard(current: number, key: string, range = layoutPreferenceRange()): number | null {
  const width = clampListWidth(current, range);
  if (key === 'ArrowLeft') return clampListWidth(width - 16, range);
  if (key === 'ArrowRight') return clampListWidth(width + 16, range);
  if (key === 'Home') return range.min;
  if (key === 'End') return range.max;
  if (key === 'Enter') return clampListWidth(DEFAULT_LAYOUT_PREFERENCES.listWidth, range);
  return null;
}

export function normalizeLayoutPreferences(value: unknown): LayoutPreferences {
  if (!value || typeof value !== 'object') return { ...DEFAULT_LAYOUT_PREFERENCES };
  const input = value as Partial<LayoutPreferences>;
  return {
    version: 1,
    sidebarCollapsed: input.sidebarCollapsed === true,
    listWidth: clampListWidth(input.listWidth ?? DEFAULT_LAYOUT_PREFERENCES.listWidth, {
      min: LEGACY_MIN_WIDTH, max: MAX_LIST_WIDTH
    }),
    ...(input.singleKeyShortcuts === false ? { singleKeyShortcuts: false } : {}),
    density: input.density === 'compact' ? 'compact' : 'comfortable',
    readingLayout: input.readingLayout === 'split' ? 'split' : 'list'
  };
}

export function readLayoutPreferences(storage?: Storage): LayoutPreferences {
  if (!storage) return { ...DEFAULT_LAYOUT_PREFERENCES };
  try {
    const raw = storage.getItem(LAYOUT_PREFERENCES_KEY);
    return raw ? normalizeLayoutPreferences(JSON.parse(raw)) : { ...DEFAULT_LAYOUT_PREFERENCES };
  } catch {
    return { ...DEFAULT_LAYOUT_PREFERENCES };
  }
}

export function writeLayoutPreferences(preferences: LayoutPreferences, storage?: Storage) {
  if (!storage) return;
  try {
    storage.setItem(LAYOUT_PREFERENCES_KEY, JSON.stringify(normalizeLayoutPreferences(preferences)));
  } catch {
    // Private browsing and disabled storage are supported as an in-memory fallback.
  }
}
