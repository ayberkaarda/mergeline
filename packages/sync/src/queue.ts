/** Identifies one queued update: the writer (one provider instance, e.g. a tab) and its id. */
export interface QueueKey {
  writer: string;
  /** Increasing per writer. */
  id: number;
}

/** A local update that has not been acknowledged by the relay yet. */
export interface QueuedUpdate extends QueueKey {
  update: Uint8Array;
}

/**
 * Durable storage for a document's outbound queue. Each store instance belongs to one document;
 * several writers (tabs) may share it, so entries are always addressed by their full key and
 * never by range. Writes may be issued without awaiting the previous one; implementations apply
 * them in call order.
 */
export interface OutboundQueueStore {
  /** Returns every queued update of every writer, ordered by writer and id. */
  load(): Promise<QueuedUpdate[]>;
  append(entry: QueuedUpdate): Promise<void>;
  /** Removes the given entries; unknown keys are ignored. */
  remove(keys: readonly QueueKey[]): Promise<void>;
  /** Atomically removes `keys` and adds `entry` (used to merge many small updates into one). */
  replace(keys: readonly QueueKey[], entry: QueuedUpdate): Promise<void>;
  close(): Promise<void>;
}

const keyOf = ({ writer, id }: QueueKey) => `${writer}\u0000${id}`;

/** Keeps the queue in memory only: survives reconnects, not reloads. */
export class MemoryQueueStore implements OutboundQueueStore {
  readonly #entries = new Map<string, QueuedUpdate>();

  load(): Promise<QueuedUpdate[]> {
    const entries = [...this.#entries.values()].sort((a, b) =>
      a.writer === b.writer ? a.id - b.id : a.writer < b.writer ? -1 : 1,
    );
    return Promise.resolve(entries);
  }

  append(entry: QueuedUpdate): Promise<void> {
    this.#entries.set(keyOf(entry), entry);
    return Promise.resolve();
  }

  remove(keys: readonly QueueKey[]): Promise<void> {
    for (const key of keys) this.#entries.delete(keyOf(key));
    return Promise.resolve();
  }

  replace(keys: readonly QueueKey[], entry: QueuedUpdate): Promise<void> {
    for (const key of keys) this.#entries.delete(keyOf(key));
    this.#entries.set(keyOf(entry), entry);
    return Promise.resolve();
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}
