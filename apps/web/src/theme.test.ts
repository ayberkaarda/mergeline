// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initTheme, resolveTheme, setTheme } from './theme';

function mockSystem(light: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: light && query === '(prefers-color-scheme: light)',
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  delete document.documentElement.dataset.theme;
});

describe('theme', () => {
  it('follows the system preference while nothing is stored', () => {
    mockSystem(true);
    expect(resolveTheme()).toBe('light');
    mockSystem(false);
    expect(resolveTheme()).toBe('dark');
  });

  it('applies and persists an explicit choice over the system preference', () => {
    mockSystem(false);
    setTheme('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(localStorage.getItem('mergeline:theme')).toBe('light');

    delete document.documentElement.dataset.theme;
    initTheme();
    expect(document.documentElement.dataset.theme).toBe('light');
  });

  it('ignores unknown stored values', () => {
    mockSystem(false);
    localStorage.setItem('mergeline:theme', 'sepia');
    expect(resolveTheme()).toBe('dark');
  });
});
