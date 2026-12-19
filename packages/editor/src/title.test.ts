import { describe, expect, it } from 'vitest';
import { MAX_TITLE_LENGTH, UNTITLED, normalizeTitle } from './title';

describe('normalizeTitle', () => {
  it('collapses whitespace', () => {
    expect(normalizeTitle('  Meeting \n  notes  ')).toBe('Meeting notes');
  });

  it('falls back to the untitled label', () => {
    expect(normalizeTitle('   ')).toBe(UNTITLED);
  });

  it('caps very long titles', () => {
    expect(normalizeTitle('a'.repeat(MAX_TITLE_LENGTH + 50))).toHaveLength(MAX_TITLE_LENGTH);
  });
});
