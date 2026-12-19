import { apply, freeze, OperationError, transform, type Operation } from './operation.js';

/** An operation in the server's history: the op that turned revision `index` into `index + 1`. */
export interface HistoryEntry {
  readonly op: Operation;
  readonly site: string;
  readonly session: number;
  readonly seq: number;
}

export type ReceiveResult =
  | {
      kind: 'applied';
      /** The operation as applied, transformed against everything the client had not seen. */
      op: Operation;
      /** Server revision after applying it. */
      revision: number;
      /** How many history entries it was transformed against. */
      transforms: number;
    }
  /** The server already applied this `(site, session, seq)`; nothing changed. */
  | { kind: 'duplicate'; revision: number };

/**
 * When two sites insert at the same position, the one with the smaller id goes first. Server and
 * clients must use the same rule.
 */
export function insertsFirst(site: string, otherSite: string): boolean {
  return site < otherSite;
}

/**
 * The central OT server. It owns the only authoritative order of operations: a linear history in
 * which revision `n` is the document after the first `n` operations. A client submits an
 * operation together with the revision it was based on; the server transforms it against every
 * operation applied since then, appends it and broadcasts the transformed version.
 */
export class OtServer {
  #document: string;
  readonly #history: HistoryEntry[] = [];
  /** Last applied sequence number per `site` and `session`. */
  readonly #lastSeq = new Map<string, Map<number, number>>();
  #transforms = 0;

  constructor(document = '') {
    this.#document = document;
  }

  get document(): string {
    return this.#document;
  }

  get revision(): number {
    return this.#history.length;
  }

  /** Operation pairs transformed so far: the server's share of the OT work. */
  get transforms(): number {
    return this.#transforms;
  }

  get history(): readonly HistoryEntry[] {
    return this.#history;
  }

  /** History entries after `revision`, i.e. what a client at `revision` is missing. */
  since(revision: number): HistoryEntry[] {
    this.#checkRevision(revision);
    return this.#history.slice(revision);
  }

  /**
   * Applies an operation from `site`/`session` based on `revision`. The server keeps its own
   * frozen copy, so later changes to `op` by the caller cannot alter the history.
   */
  receive(
    site: string,
    session: number,
    revision: number,
    seq: number,
    op: Operation,
  ): ReceiveResult {
    this.#checkRevision(revision);
    let sessions = this.#lastSeq.get(site);
    if (!sessions) this.#lastSeq.set(site, (sessions = new Map()));
    if (seq <= (sessions.get(session) ?? -1)) {
      return { kind: 'duplicate', revision: this.revision };
    }
    let transformed = freeze(op);
    const concurrent = this.#history.slice(revision);
    for (const entry of concurrent) {
      [transformed] = transform(transformed, entry.op, insertsFirst(site, entry.site));
    }
    this.#transforms += concurrent.length;
    transformed = freeze(transformed);
    this.#document = apply(this.#document, transformed);
    this.#history.push(Object.freeze({ op: transformed, site, session, seq }));
    sessions.set(session, seq);
    return {
      kind: 'applied',
      op: transformed,
      revision: this.revision,
      transforms: concurrent.length,
    };
  }

  #checkRevision(revision: number): void {
    if (!Number.isInteger(revision) || revision < 0 || revision > this.revision) {
      throw new OperationError(`unknown revision ${revision} (server is at ${this.revision})`);
    }
  }
}
