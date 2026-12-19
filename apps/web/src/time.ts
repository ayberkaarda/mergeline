const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Compact time for lists: `now`, `12 min`, `14:05` today, weekday within the last week,
 * `8 Dec` this year, `8 Dec 2025` before.
 */
export function formatShortTime(
  timestamp: number,
  now: number = Date.now(),
  locale?: string,
): string {
  const diff = now - timestamp;
  if (diff < MINUTE) return 'now';
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)} min`;
  const then = new Date(timestamp);
  const today = new Date(now);
  if (then.toDateString() === today.toDateString()) {
    return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(then);
  }
  if (diff < 6 * DAY) {
    return new Intl.DateTimeFormat(locale, { weekday: 'short' }).format(then);
  }
  const sameYear = then.getFullYear() === today.getFullYear();
  return new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'short',
    ...(sameYear ? {} : { year: 'numeric' }),
  }).format(then);
}

const fullFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** Full date and time, for tooltips. */
export function formatFullTime(timestamp: number): string {
  return fullFormat.format(timestamp);
}
