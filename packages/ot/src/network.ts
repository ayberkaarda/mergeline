/**
 * A deterministic, virtual-time network for comparing sync strategies.
 *
 * It models the same things as the lab's `SimulatedLink` from `@mergeline/sync` (a cable per
 * client with an on/off switch, latency, jitter and packet loss, with frame and byte counters),
 * but runs on a virtual clock instead of `setTimeout`: a whole scenario runs synchronously and
 * yields the same timeline for the same seed, which is what tests and a step-through UI need.
 *
 * Semantics:
 * - A link joins two nodes. It carries a connection while the link is online and both nodes are
 *   up. The connection opens `latencyMs` after that becomes true, on both ends at once.
 * - Frames are delivered in order per direction after `latencyMs` plus a random jitter.
 * - Like a WebSocket, a connection is reliable or broken: a lost frame (`dropRate`) resets it.
 *   Both ends see a close, frames still in flight are discarded, and the connection is retried
 *   after {@link RETRY_AFTER_LOSS_MS} (plus `latencyMs` to open). Protocols recover through their
 *   reconnect handshake. The positive retry delay keeps a link with 100% loss from reconnecting
 *   forever within one instant of virtual time.
 * - Every link should get its own random stream (see {@link streamSeed}), so traffic on one link
 *   does not shift the jitter and loss pattern of another.
 */

export interface LinkConditions {
  online: boolean;
  latencyMs: number;
  jitterMs: number;
  dropRate: number;
}

export interface LinkStats {
  /** Frames and bytes put on the wire from end `a` to end `b` (client to server). */
  framesUp: number;
  framesDown: number;
  bytesUp: number;
  bytesDown: number;
  /** Frames lost to `dropRate`; each one reset the connection. */
  dropped: number;
  /** Frames sent on a connection that was already broken or closed; they never left. */
  discarded: number;
  connections: number;
}

/**
 * What happened to a frame handed to {@link Port.send}: put on the wire, lost (and the
 * connection reset), or discarded because the connection was already broken.
 */
export type SendStatus = 'transmitted' | 'dropped' | 'discarded';

/** Delay before a connection reset by a lost frame is retried, in virtual milliseconds. */
export const RETRY_AFTER_LOSS_MS = 50;

/** Derives an independent seed for one random stream (e.g. one link) from a scenario seed. */
export function streamSeed(seed: number, label: string): number {
  // FNV-1a over the label, mixed with the seed.
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < label.length; i++) {
    h ^= label.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** Mulberry32: a small seeded PRNG returning numbers in [0, 1). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Task {
  at: number;
  order: number;
  run: () => void;
}

/** A virtual clock with an ordered task queue. Tasks at the same time run in insertion order. */
export class Scheduler {
  #now = 0;
  #order = 0;
  #task = 0;
  readonly #queue: Task[] = [];

  get now(): number {
    return this.#now;
  }

  /** Number of the task that is running (1 for the first one); 0 before any task ran. */
  get task(): number {
    return this.#task;
  }

  get idle(): boolean {
    return this.#queue.length === 0;
  }

  at(time: number, run: () => void): void {
    const task = { at: Math.max(time, this.#now), order: this.#order++, run };
    // Binary search for the first task that runs after this one.
    let lo = 0;
    let hi = this.#queue.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const other = this.#queue[mid]!;
      if (other.at < task.at || (other.at === task.at && other.order < task.order)) lo = mid + 1;
      else hi = mid;
    }
    this.#queue.splice(lo, 0, task);
  }

  after(delay: number, run: () => void): void {
    this.at(this.#now + delay, run);
  }

  /** Runs the next task. Returns false when the queue is empty. */
  step(): boolean {
    const task = this.#queue.shift();
    if (!task) return false;
    this.#now = task.at;
    this.#task++;
    task.run();
    return true;
  }

  /** Runs tasks until the queue is empty or the next one is later than `until`. */
  run(until = Infinity, maxTasks = 1_000_000): void {
    let budget = maxTasks;
    while (this.#queue.length > 0 && this.#queue[0]!.at <= until) {
      if (budget-- <= 0) throw new Error('scheduler did not settle');
      this.step();
    }
    if (until !== Infinity && until > this.#now) this.#now = until;
  }
}

/** One end of a link's current connection. */
export interface Port {
  send(data: Uint8Array): SendStatus;
}

/** What a node does with a link. */
export interface LinkHandlers {
  open(port: Port): void;
  message(data: Uint8Array): void;
  close(): void;
}

export class Node {
  #up = true;
  readonly links = new Set<VirtualLink>();

  constructor(readonly id: string) {}

  get up(): boolean {
    return this.#up;
  }

  setUp(up: boolean): void {
    this.#up = up;
    for (const link of this.links) link.refresh();
  }
}

interface Connection {
  /** Incremented per connection so stale deliveries can be recognised. */
  generation: number;
  open: boolean;
  /** A frame was lost; the connection is reset at the next tick. */
  broken: boolean;
  lastDelivery: { a: number; b: number };
}

export class VirtualLink {
  readonly conditions: LinkConditions;
  readonly stats: LinkStats = {
    framesUp: 0,
    framesDown: 0,
    bytesUp: 0,
    bytesDown: 0,
    dropped: 0,
    discarded: 0,
    connections: 0,
  };
  #handlers: { a?: LinkHandlers; b?: LinkHandlers } = {};
  #connection: Connection | undefined;
  #generation = 0;

  constructor(
    readonly scheduler: Scheduler,
    readonly a: Node,
    readonly b: Node,
    readonly random: () => number,
    conditions: Partial<LinkConditions> = {},
  ) {
    this.conditions = { online: true, latencyMs: 0, jitterMs: 0, dropRate: 0, ...conditions };
    a.links.add(this);
    b.links.add(this);
  }

  /** Registers the handlers of one end. Connect once both ends are attached. */
  attach(side: 'a' | 'b', handlers: LinkHandlers): void {
    this.#handlers[side] = handlers;
    this.refresh();
  }

  get usable(): boolean {
    return this.conditions.online && this.a.up && this.b.up;
  }

  get open(): boolean {
    return this.#connection?.open ?? false;
  }

  setOnline(online: boolean): void {
    this.conditions.online = online;
    this.refresh();
  }

  set(conditions: Partial<Omit<LinkConditions, 'online'>>): void {
    Object.assign(this.conditions, conditions);
  }

  /** Opens or closes the connection to match the link and node states. */
  refresh(): void {
    if (!this.#handlers.a || !this.#handlers.b) return;
    if (!this.usable) {
      this.#reset();
      return;
    }
    if (this.#connection) return;
    const connection: Connection = {
      generation: ++this.#generation,
      open: false,
      broken: false,
      lastDelivery: { a: 0, b: 0 },
    };
    this.#connection = connection;
    this.scheduler.after(this.conditions.latencyMs, () => {
      if (this.#connection !== connection) return;
      connection.open = true;
      this.stats.connections++;
      this.#handlers.a?.open(this.#port('a', connection));
      this.#handlers.b?.open(this.#port('b', connection));
    });
  }

  #port(from: 'a' | 'b', connection: Connection): Port {
    return {
      send: (data) => {
        if (this.#connection !== connection || !connection.open || connection.broken) {
          this.stats.discarded++;
          return 'discarded';
        }
        if (this.conditions.dropRate > 0 && this.random() < this.conditions.dropRate) {
          this.stats.dropped++;
          connection.broken = true;
          this.scheduler.after(0, () => {
            if (this.#connection !== connection) return;
            this.#reset();
            this.scheduler.after(RETRY_AFTER_LOSS_MS, () => this.refresh());
          });
          return 'dropped';
        }
        if (from === 'a') {
          this.stats.framesUp++;
          this.stats.bytesUp += data.length;
        } else {
          this.stats.framesDown++;
          this.stats.bytesDown += data.length;
        }
        const { latencyMs, jitterMs } = this.conditions;
        const jitter = jitterMs > 0 ? Math.floor(this.random() * jitterMs) : 0;
        const at = Math.max(this.scheduler.now + latencyMs + jitter, connection.lastDelivery[from]);
        connection.lastDelivery[from] = at;
        const to = from === 'a' ? 'b' : 'a';
        const copy = data.slice();
        this.scheduler.at(at, () => {
          if (this.#connection === connection) this.#handlers[to]?.message(copy);
        });
        return 'transmitted';
      },
    };
  }

  #reset(): void {
    const connection = this.#connection;
    if (!connection) return;
    this.#connection = undefined;
    if (connection.open) {
      this.#handlers.a?.close();
      this.#handlers.b?.close();
    }
  }
}
