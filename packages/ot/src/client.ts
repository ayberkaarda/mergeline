import { apply, compose, freeze, OperationError, transform, type Operation } from './operation.js';
import { insertsFirst } from './server.js';

/** A local operation the server has not acknowledged yet. */
export interface PendingOperation {
  readonly op: Operation;
  readonly seq: number;
}

/**
 * The three states of an OT client (Jupiter / ot.js style):
 *
 * - `synchronized`: no local changes in flight.
 * - `awaiting-confirm`: one operation is in flight; the client waits for its ack.
 * - `awaiting-with-buffer`: one operation is in flight and later local edits are composed into a
 *   buffer that is sent once the ack arrives.
 *
 * At most one operation is in flight, so the server only ever has to transform it against the
 * operations of other sites.
 */
export type ClientState =
  | { kind: 'synchronized' }
  | { kind: 'awaiting-confirm'; outstanding: PendingOperation }
  | { kind: 'awaiting-with-buffer'; outstanding: PendingOperation; buffer: Operation };

export interface OtClientOptions {
  site: string;
  document?: string;
  /** Server revision `document` corresponds to. */
  revision?: number;
  /**
   * Identifies this client instance next to `site`; sequence numbers count per session. Defaults
   * to a random 32-bit number, so a client recreated from saved `document` and `revision` never
   * reuses the sequence numbers of an earlier instance.
   */
  session?: number;
  /** Sends a local operation to the server. Called only while connected. */
  submit(revision: number, seq: number, op: Operation): void;
}

/** What happened to an operation that came from the server. */
export interface RemoteResult {
  /** The operation as applied locally (after transforming it against pending local edits). */
  op: Operation;
  /** Operation pairs transformed for it: 0, 1 or 2. */
  transforms: number;
}

export class OtClient {
  readonly site: string;
  readonly session: number;
  #document: string;
  #revision: number;
  #state: ClientState = { kind: 'synchronized' };
  #nextSeq = 0;
  #connected = false;
  #transforms = 0;
  readonly #submit: OtClientOptions['submit'];

  constructor({
    site,
    document = '',
    revision = 0,
    session = Math.floor(Math.random() * 2 ** 32),
    submit,
  }: OtClientOptions) {
    if (!Number.isSafeInteger(session) || session < 0) {
      throw new OperationError(`invalid session ${session}`);
    }
    this.site = site;
    this.session = session;
    this.#document = document;
    this.#revision = revision;
    this.#submit = submit;
  }

  get document(): string {
    return this.#document;
  }

  /** The last server revision this client has integrated. */
  get revision(): number {
    return this.#revision;
  }

  get state(): ClientState {
    return this.#state;
  }

  get connected(): boolean {
    return this.#connected;
  }

  /** Operation pairs transformed on this client so far. */
  get transforms(): number {
    return this.#transforms;
  }

  /** Local operations not yet confirmed by the server (0, 1 or 2 composed ops). */
  get pendingCount(): number {
    return this.#state.kind === 'synchronized'
      ? 0
      : this.#state.kind === 'awaiting-confirm'
        ? 1
        : 2;
  }

  /**
   * Applies a local edit. It is sent at once when nothing is in flight, otherwise composed into
   * the buffer. Returns whether it was sent now.
   */
  applyLocal(op: Operation): boolean {
    op = freeze(op);
    this.#document = apply(this.#document, op);
    const state = this.#state;
    if (state.kind === 'synchronized') {
      const outstanding = { op, seq: this.#nextSeq++ };
      this.#state = { kind: 'awaiting-confirm', outstanding };
      return this.#send(outstanding);
    }
    if (state.kind === 'awaiting-confirm') {
      this.#state = { ...state, kind: 'awaiting-with-buffer', buffer: op };
    } else {
      this.#state = { ...state, buffer: compose(state.buffer, op) };
    }
    return false;
  }

  /**
   * Integrates an operation broadcast by the server for `revision`. The client's own operation
   * coming back (after a reconnect catch-up) counts as its acknowledgement.
   */
  applyRemote(
    revision: number,
    site: string,
    session: number,
    seq: number,
    op: Operation,
  ): RemoteResult | 'ack' {
    if (revision !== this.#revision + 1) {
      throw new OperationError(`expected revision ${this.#revision + 1}, got ${revision}`);
    }
    if (site === this.site && session === this.session) {
      if (!this.acknowledge(revision, seq)) {
        throw new OperationError(`own operation ${seq} is not the one in flight`);
      }
      return 'ack';
    }
    // Compute everything first and commit only if every step succeeded, so a malformed
    // operation leaves the client unchanged and a corrected one can still be applied.
    const state = this.#state;
    let incoming = op;
    let transforms = 0;
    let next: ClientState = state;
    if (state.kind !== 'synchronized') {
      const mineFirst = insertsFirst(this.site, site);
      const [outstanding, afterOutstanding] = transform(state.outstanding.op, incoming, mineFirst);
      incoming = afterOutstanding;
      transforms++;
      if (state.kind === 'awaiting-with-buffer') {
        const [buffer, afterBuffer] = transform(state.buffer, incoming, mineFirst);
        incoming = afterBuffer;
        transforms++;
        next = { ...state, outstanding: { ...state.outstanding, op: outstanding }, buffer };
      } else {
        next = { ...state, outstanding: { ...state.outstanding, op: outstanding } };
      }
    }
    const document = apply(this.#document, incoming);
    this.#document = document;
    this.#state = next;
    this.#revision = revision;
    this.#transforms += transforms;
    return { op: incoming, transforms };
  }

  /** The server applied the outstanding operation `seq` as `revision`. Stale acks are ignored. */
  acknowledge(revision: number, seq: number): boolean {
    const state = this.#state;
    if (state.kind === 'synchronized' || state.outstanding.seq !== seq) return false;
    if (revision !== this.#revision + 1) {
      throw new OperationError(`ack for revision ${revision}, client is at ${this.#revision}`);
    }
    this.#revision = revision;
    if (state.kind === 'awaiting-confirm') {
      this.#state = { kind: 'synchronized' };
    } else {
      const outstanding = { op: state.buffer, seq: this.#nextSeq++ };
      this.#state = { kind: 'awaiting-confirm', outstanding };
      this.#send(outstanding);
    }
    return true;
  }

  /** The session is ready (the server's catch-up is complete): resend what is in flight. */
  connect(): boolean {
    this.#connected = true;
    const state = this.#state;
    return state.kind !== 'synchronized' && this.#send(state.outstanding);
  }

  disconnect(): void {
    this.#connected = false;
  }

  #send(pending: PendingOperation): boolean {
    if (!this.#connected) return false;
    this.#submit(this.#revision, pending.seq, pending.op);
    return true;
  }
}
