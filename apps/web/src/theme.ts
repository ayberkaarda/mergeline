import { useSyncExternalStore } from 'react';

export type Theme = 'dark' | 'light';

const STORAGE_KEY = 'mergeline:theme';
const LIGHT_QUERY = '(prefers-color-scheme: light)';
/** Matches --surface-0 in each theme, for the browser chrome. */
const CHROME_COLOR: Record<Theme, string> = { dark: '#0d0f11', light: '#f4f5f6' };

const listeners = new Set<() => void>();

function isTheme(value: unknown): value is Theme {
  return value === 'dark' || value === 'light';
}

/** The theme the user picked in this browser, if any. */
export function storedTheme(): Theme | null {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    return isTheme(value) ? value : null;
  } catch {
    return null;
  }
}

export function systemTheme(): Theme {
  return typeof window.matchMedia === 'function' && window.matchMedia(LIGHT_QUERY).matches
    ? 'light'
    : 'dark';
}

/** Stored choice first, then the system preference; dark when neither says otherwise. */
export function resolveTheme(): Theme {
  return storedTheme() ?? systemTheme();
}

function apply(theme: Theme): void {
  const root = document.documentElement;
  if (root.dataset.theme !== theme) root.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', CHROME_COLOR[theme]);
  listeners.forEach((listener) => listener());
}

/** Persists an explicit choice and applies it at once. */
export function setTheme(theme: Theme): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // Private modes may refuse storage; the choice still applies to this page.
  }
  apply(theme);
}

let started = false;

/**
 * Applies the theme before the first render and keeps it current: system changes apply while
 * no explicit choice is stored, and a choice made in another tab follows here.
 */
export function initTheme(): void {
  apply(resolveTheme());
  if (started) return;
  started = true;
  if (typeof window.matchMedia === 'function') {
    window.matchMedia(LIGHT_QUERY).addEventListener('change', () => {
      if (!storedTheme()) apply(systemTheme());
    });
  }
  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEY) apply(resolveTheme());
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function currentTheme(): Theme {
  const value = document.documentElement.dataset.theme;
  return isTheme(value) ? value : resolveTheme();
}

/** Current theme; re-renders when it changes. */
export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, currentTheme, () => 'dark');
}
