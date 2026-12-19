/**
 * Fixed-capacity log that keeps the newest entries: pushing past the capacity drops the oldest.
 * Long fuzz runs therefore never grow memory.
 */
export class RingBuffer<T> {
  readonly capacity: number;
  readonly #slots: (T | undefined)[];
  /** Index of the oldest entry. */
  #head = 0;
  #size = 0;
  #total = 0;

  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError('capacity must be ≥ 1');
    this.capacity = capacity;
    this.#slots = new Array<T | undefined>(capacity);
  }

  /** Entries currently held. */
  get size(): number {
    return this.#size;
  }

  /** Entries ever pushed, including the ones that were dropped. */
  get total(): number {
    return this.#total;
  }

  push(entry: T): void {
    const index = (this.#head + this.#size) % this.capacity;
    this.#slots[index] = entry;
    if (this.#size < this.capacity) this.#size++;
    else this.#head = (this.#head + 1) % this.capacity;
    this.#total++;
  }

  /** The newest entry. */
  last(): T | undefined {
    if (this.#size === 0) return undefined;
    return this.#slots[(this.#head + this.#size - 1) % this.capacity];
  }

  /** Replaces the newest entry, e.g. to extend a run of typing. */
  replaceLast(entry: T): void {
    if (this.#size === 0) throw new Error('nothing to replace');
    this.#slots[(this.#head + this.#size - 1) % this.capacity] = entry;
  }

  /** Oldest first. */
  toArray(): T[] {
    const entries: T[] = [];
    for (let offset = 0; offset < this.#size; offset++) {
      entries.push(this.#slots[(this.#head + offset) % this.capacity] as T);
    }
    return entries;
  }

  clear(): void {
    this.#slots.fill(undefined);
    this.#head = 0;
    this.#size = 0;
    this.#total = 0;
  }
}
