/** A local update that has not been acknowledged by the relay yet. */
export interface QueuedUpdate {
  /** Increasing per document; the relay acknowledges "everything up to id". */
  id: number;
  update: Uint8Array;
}

/**
 * Durable storage for a document's outbound queue. Each store instance belongs to one document.
 * Writes may be issued without awaiting the previous one; implementations apply them in call
 * order.
 */
export interface OutboundQueueStore {
  /** Returns every queued update in id order. */
  load(): Promise<QueuedUpdate[]>;
  append(entry: QueuedUpdate): Promise<void>;
  /** Removes every entry with `id <= id`. */
  removeThrough(id: number): Promise<void>;
  /** Atomically replaces the whole queue (used to merge many small updates into one). */
  replaceAll(entries: QueuedUpdate[]): Promise<void>;
  close(): Promise<void>;
}

/** Keeps the queue in memory only: survives reconnects, not reloads. */
export class MemoryQueueStore implements OutboundQueueStore {
  #entries: QueuedUpdate[] = [];

  load(): Promise<QueuedUpdate[]> {
    return Promise.resolve([...this.#entries]);
  }

  append(entry: QueuedUpdate): Promise<void> {
    this.#entries.push(entry);
    return Promise.resolve();
  }

  removeThrough(id: number): Promise<void> {
    this.#entries = this.#entries.filter((entry) => entry.id > id);
    return Promise.resolve();
  }

  replaceAll(entries: QueuedUpdate[]): Promise<void> {
    this.#entries = [...entries];
    return Promise.resolve();
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}
