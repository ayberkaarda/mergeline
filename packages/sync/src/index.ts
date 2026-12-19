export interface BackoffOptions {
  /** Delay before the first retry, in milliseconds. */
  baseMs?: number;
  /** Upper bound for any single delay, in milliseconds. */
  maxMs?: number;
  /** Random source in [0, 1); injectable for deterministic tests. */
  random?: () => number;
}

/**
 * Exponential backoff with "full jitter": the delay for `attempt` (0-based) is drawn uniformly
 * from [0, min(maxMs, baseMs * 2^attempt)).
 */
export function backoffDelay(attempt: number, options: BackoffOptions = {}): number {
  const { baseMs = 250, maxMs = 30_000, random = Math.random } = options;
  if (!Number.isInteger(attempt) || attempt < 0) {
    throw new RangeError(`attempt must be a non-negative integer, got ${attempt}`);
  }
  const ceiling = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.floor(random() * ceiling);
}
