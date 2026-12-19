/**
 * Work that must finish before the page may reload (for example to activate an app update):
 * open documents flushing to IndexedDB and title drafts not yet stored.
 */
type Flush = () => Promise<void>;

const flushers = new Set<Flush>();

/** Registers a flush function; returns a function that unregisters it. */
export function registerPendingWork(flush: Flush): () => void {
  flushers.add(flush);
  return () => {
    flushers.delete(flush);
  };
}

/** Runs every registered flush; rejects if any of them fails. */
export async function flushPendingWork(): Promise<void> {
  const results = await Promise.allSettled([...flushers].map((flush) => flush()));
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
}
