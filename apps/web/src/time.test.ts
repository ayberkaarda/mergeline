import { describe, expect, it } from 'vitest';
import { formatShortTime } from './time';

const now = new Date(2026, 11, 19, 15, 30).getTime();

describe('formatShortTime', () => {
  it('says now for the last minute and minutes for the last hour', () => {
    expect(formatShortTime(now - 10_000, now, 'en-GB')).toBe('now');
    expect(formatShortTime(now - 12 * 60_000, now, 'en-GB')).toBe('12 min');
  });

  it('uses the clock earlier today', () => {
    expect(formatShortTime(new Date(2026, 11, 19, 9, 5).getTime(), now, 'en-GB')).toBe('09:05');
  });

  it('uses the weekday within the last week', () => {
    expect(formatShortTime(new Date(2026, 11, 15, 10).getTime(), now, 'en-GB')).toBe('Tue');
  });

  it('uses day and month this year, adding the year before', () => {
    expect(formatShortTime(new Date(2026, 11, 2, 10).getTime(), now, 'en-GB')).toBe('2 Dec');
    expect(formatShortTime(new Date(2025, 5, 8, 10).getTime(), now, 'en-GB')).toBe('8 Jun 2025');
  });
});
