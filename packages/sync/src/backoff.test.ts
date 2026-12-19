import { describe, expect, it } from 'vitest';
import { backoffDelay } from './backoff.js';

describe('backoffDelay', () => {
  it('grows exponentially up to the cap', () => {
    const almostOne = () => 0.999_999;
    expect(backoffDelay(0, { baseMs: 100, random: almostOne })).toBe(99);
    expect(backoffDelay(3, { baseMs: 100, random: almostOne })).toBe(799);
    expect(backoffDelay(20, { baseMs: 100, maxMs: 5_000, random: almostOne })).toBe(4_999);
  });

  it('applies full jitter', () => {
    expect(backoffDelay(5, { random: () => 0 })).toBe(0);
  });

  it('rejects invalid attempts', () => {
    expect(() => backoffDelay(-1)).toThrow(RangeError);
    expect(() => backoffDelay(1.5)).toThrow(RangeError);
  });
});
