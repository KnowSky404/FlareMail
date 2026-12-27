import { browser } from '$app/env';

export type ThemePreference = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'flaremail-theme';

const isThemePreference = (value: string | null): value is ThemePreference =>
  value === 'light' || value === 'dark' || value === 'system';

export const readThemePreference = (): ThemePreference => {
  if (!browser) {
    return 'system';
  }

  try {
    const value = localStorage.getItem(THEME_STORAGE_KEY);
    return isThemePreference(value) ? value : 'system';
  } catch {
    return 'system';
  }
};

export const resolveTheme = (
  preference: ThemePreference,
  prefersDark = browser && matchMedia('(prefers-color-scheme: dark)').matches
): ResolvedTheme => (preference === 'system' ? (prefersDark ? 'dark' : 'light') : preference);

let transitionFrame: number | undefined;

export const applyTheme = (preference: ThemePreference): ResolvedTheme => {
  const resolved = resolveTheme(preference);

  if (browser) {
    const root = document.documentElement;
    if (root.dataset.theme && root.dataset.theme !== resolved) {
      // Paint the new palette atomically. Interpolating both text and background
      // through mid-gray briefly makes controls unreadable.
      if (transitionFrame !== undefined) cancelAnimationFrame(transitionFrame);
      root.dataset.themeChanging = '';
      transitionFrame = requestAnimationFrame(() => {
        transitionFrame = requestAnimationFrame(() => {
          delete root.dataset.themeChanging;
          transitionFrame = undefined;
        });
      });
    }
    root.dataset.theme = resolved;
    root.dataset.themePreference = preference;
    try {
      localStorage.setItem(THEME_STORAGE_KEY, preference);
    } catch {
      // Theme remains applied for this tab when persistence is unavailable.
    }
    window.dispatchEvent(
      new CustomEvent('flaremail:theme-change', { detail: { preference, resolved } })
    );
  }

  return resolved;
};

export const nextThemePreference = (preference: ThemePreference): ThemePreference =>
  preference === 'system' ? 'light' : preference === 'light' ? 'dark' : 'system';
