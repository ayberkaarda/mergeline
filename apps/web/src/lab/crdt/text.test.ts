import { describe, expect, it } from 'vitest';
import { blocksToText, diffText, lineOf, mapOffset } from './text';

describe('plain-text helpers', () => {
  it('turns blocks into one line per heading, paragraph and list item', () => {
    expect(
      blocksToText([
        { kind: 'heading', text: 'Title' },
        { kind: 'paragraph', text: 'Body.' },
        { kind: 'bullets', items: ['one', 'two'] },
      ]),
    ).toBe('Title\nBody.\n• one\n• two');
  });

  it('finds the single replacement between two texts', () => {
    expect(diffText('abc', 'abc')).toBeUndefined();
    expect(diffText('abc', 'abXc')).toEqual({ at: 2, removed: 0, inserted: 'X' });
    expect(diffText('abcd', 'ad')).toEqual({ at: 1, removed: 2, inserted: '' });
    expect(diffText('aaa', 'aaaa')).toEqual({ at: 3, removed: 0, inserted: 'a' });
    expect(diffText('hello', 'help!')).toEqual({ at: 3, removed: 2, inserted: 'p!' });
  });

  it('moves a caret with a change made elsewhere', () => {
    const change = { at: 2, removed: 1, inserted: 'XYZ' };
    expect(mapOffset(1, change)).toBe(1);
    expect(mapOffset(2, change)).toBe(2);
    expect(mapOffset(3, change)).toBe(5);
    expect(mapOffset(6, change)).toBe(8);
    expect(mapOffset(4, undefined)).toBe(4);
  });

  it('finds a line with its break', () => {
    const text = 'one\ntwo\nthree';
    expect(lineOf(text, 'two')).toEqual({ start: 4, length: 4 });
    expect(lineOf(text, 'thr')).toEqual({ start: 7, length: 6 });
    expect(lineOf('only', 'nl')).toEqual({ start: 0, length: 4 });
    expect(() => lineOf(text, 'four')).toThrow();
  });
});
