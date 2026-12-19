import { describe, expect, it } from 'vitest';
import { UNTITLED, normalizeTitle } from './index';

describe('normalizeTitle', () => {
  it('collapses whitespace', () => {
    expect(normalizeTitle('  Meeting \n  notes  ')).toBe('Meeting notes');
  });

  it('falls back to the untitled label', () => {
    expect(normalizeTitle('   ')).toBe(UNTITLED);
  });
});
