import { existsSync } from 'node:fs';
import { initCrdt, WasmTextDoc } from '@mergeline/crdt-wasm';
import {
  decodeMessage,
  encodeMessage,
  type Message,
  MessageType,
  type TransportFactory,
  type TransportHandlers,
} from '@mergeline/sync';
import type { PeerHandle } from '@mergeline/sync/server';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CrdtSyncClient } from './client';
import { CrdtRelay } from './relay';
import { canonicalCrdtState, crdtVerdict, diffChangesDoc } from './session';

const built = existsSync(
  new URL('../../../../../packages/crdt-wasm/dist/wasm/mergeline_crdt_bg.wasm', import.meta.url),
);

const ACK_TIMEOUT_MS = 1_000;
const RESYNC_MS = 500;

/**
 * A link between one client and the relay that moves nothing by itself: the test delivers,
 * drops, duplicates or reorders every frame.
 */
class ManualWire {
  /** Client → relay frames not delivered yet. */
  readonly up: Uint8Array[] = [];
  /** Relay → client frames not delivered yet. */
  readonly down: Uint8Array[] = [];
  readonly #relay: CrdtRelay;
  readonly #id: string;
  #handlers: TransportHandlers | undefined;
  #peer: PeerHandle | undefined;

  constructor(relay: CrdtRelay, id: string) {
    this.#relay = relay;
    this.#id = id;
  }

  readonly transport: TransportFactory = (handlers) => {
    this.#handlers = handlers;
    this.#peer = this.#relay.accept(
      { send: (frame) => void this.down.push(frame.slice()), close: () => undefined },
      this.#id,
    );
    return {
      send: (frame) => void this.up.push(frame.slice()),
      close: () => this.#peer?.closed(),
    };
  };

  /** The connection opens: the client sends its Hello. */
  open(): void {
    this.#handlers?.onOpen();
  }

  /** Kinds of the frames waiting in one direction. */
  kinds(direction: 'up' | 'down'): string[] {
    return this[direction].map((frame) => kindOf(decodeMessage(frame)));
  }

  deliverUp(index = 0): void {
    const [frame] = this.up.splice(index, 1);
    if (frame) this.#peer?.receive(frame);
  }

  deliverDown(index = 0): void {
    const [frame] = this.down.splice(index, 1);
    if (frame) this.#handlers?.onMessage(frame);
  }

  drop(direction: 'up' | 'down', index = 0): Message {
    const [frame] = this[direction].splice(index, 1);
    if (!frame) throw new Error(`no ${direction} frame ${index}`);
    return decodeMessage(frame);
  }

  /** Puts a frame on the way to the client, as if the relay had sent it. */
  inject(message: Message): void {
    this.down.push(encodeMessage(message));
  }
}

function kindOf(message: Message): string {
  switch (message.type) {
    case MessageType.Hello:
      return 'Hello';
    case MessageType.Diff:
      return 'Diff';
    case MessageType.Update:
      return `Update ${message.ref}`;
    case MessageType.Ack:
      return `Ack ${message.ref}`;
    default:
      return String(message.type);
  }
}

interface Party {
  readonly doc: WasmTextDoc;
  readonly client: CrdtSyncClient;
  readonly wire: ManualWire;
}

/** Delivers every waiting frame on every wire, both ways, until nothing moves. */
function flush(...parties: readonly Party[]): void {
  for (let round = 0; round < 100; round++) {
    let moved = false;
    for (const { wire } of parties) {
      while (wire.up.length > 0) {
        wire.deliverUp();
        moved = true;
      }
      while (wire.down.length > 0) {
        wire.deliverDown();
        moved = true;
      }
    }
    if (!moved) return;
  }
  throw new Error('frames kept coming');
}

const stateOf = (doc: WasmTextDoc) => canonicalCrdtState(doc);

describe.skipIf(!built)('CrdtSyncClient with the relay, frame by frame', () => {
  beforeAll(async () => {
    await initCrdt();
  });

  let relay: CrdtRelay;
  const created: WasmTextDoc[] = [];
  const clients: CrdtSyncClient[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    relay = new CrdtRelay();
    const author = new WasmTextDoc(1);
    author.insert(0, 'hello');
    relay.seed(author.encodeUpdateSince());
    author.destroy();
  });

  afterEach(() => {
    for (const client of clients.splice(0)) client.destroy();
    for (const doc of created.splice(0)) doc.destroy();
    relay.close();
    vi.useRealTimers();
  });

  /** A client with the room's content, connected and synced. */
  function join(replica: number, letter: string): Party {
    const doc = new WasmTextDoc(replica);
    created.push(doc);
    doc.applyUpdate(relay.doc.encodeUpdateSince());
    const wire = new ManualWire(relay, `client-${letter}`);
    const client = new CrdtSyncClient(doc, {
      room: 'room',
      transport: wire.transport,
      ackTimeoutMs: () => ACK_TIMEOUT_MS,
      resyncIntervalMs: RESYNC_MS,
    });
    clients.push(client);
    wire.open();
    const party = { doc, client, wire };
    flush(party);
    expect(client.synced).toBe(true);
    return party;
  }

  /** Lets the resync interval run once, so every client sends a Hello. */
  const tick = (ms = RESYNC_MS) => vi.advanceTimersByTime(ms);

  const verdictOf = (...parties: readonly Party[]) =>
    crdtVerdict(
      parties.map(({ doc, client }, index) => ({
        letter: String.fromCharCode(65 + index),
        doc,
        connected: true,
        synced: client.synced,
        pending: client.pendingUpdates,
      })),
      relay.doc,
      0,
    ).state;

  function expectSame(...parties: readonly Party[]) {
    const relayState = stateOf(relay.doc);
    expect(relay.doc.pendingCount).toBe(0);
    for (const { doc, client } of parties) {
      expect(stateOf(doc)).toBe(relayState);
      expect(doc.text()).toBe(relay.doc.text());
      expect(doc.pendingCount).toBe(0);
      expect(client.pendingUpdates).toBe(0);
      expect(client.synced).toBe(true);
    }
    expect(verdictOf(...parties)).toBe('converged');
  }

  it('keeps a dropped deletion queued when a later update is acknowledged, then repairs it', () => {
    const a = join(11, 'A');
    const b = join(12, 'B');
    a.doc.delete(0, 1);
    a.doc.insert(0, 'X');
    expect(a.wire.kinds('up')).toEqual(['Update 1', 'Update 2']);
    a.wire.drop('up'); // the deletion
    flush(a, b); // the insertion arrives, is acknowledged and forwarded
    expect(relay.doc.text()).toBe('Xhello');
    expect(a.doc.text()).toBe('Xello');
    // Acknowledging ref 2 does not acknowledge the lost ref 1.
    expect(a.client.pendingUpdates).toBe(1);
    expect(a.client.synced).toBe(false);
    expect(verdictOf(a, b)).not.toBe('converged');

    tick();
    flush(a, b);
    expectSame(a, b);
    expect(b.doc.text()).toBe('Xello');
  });

  it('repairs a deletion the relay lacks even when nothing is queued for it', () => {
    const a = join(11, 'A');
    const b = join(12, 'B');
    // A deletion reaches A's document some other way than its own edits (no queue entry);
    // the state vectors stay equal, only the delete sets differ.
    const side = new WasmTextDoc(13);
    created.push(side);
    side.applyUpdate(relay.doc.encodeUpdateSince());
    side.delete(4, 1);
    a.doc.applyUpdate(side.encodeUpdateSince(a.doc.encodeStateVector()), 'elsewhere');
    expect(a.client.pendingUpdates).toBe(0);
    expect(a.doc.text()).toBe('hell');
    expect(verdictOf(a, b)).toBe('diverged');

    tick();
    flush(a, b);
    expectSame(a, b);
    expect(b.doc.text()).toBe('hell');
  });

  it('applies a duplicated frame once and settles both acknowledgements', () => {
    const a = join(11, 'A');
    const b = join(12, 'B');
    a.doc.insert(5, '!');
    const [update] = a.wire.up;
    if (!update) throw new Error('no update');
    a.wire.up.push(update.slice());
    a.wire.deliverUp();
    a.wire.deliverUp();
    expect(a.wire.kinds('down')).toEqual(['Ack 1', 'Ack 1']);
    // The second copy brought nothing new, so the relay forwarded only one update.
    expect(b.wire.kinds('down')).toEqual(['Update 2']);
    const [forwarded] = b.wire.down;
    if (forwarded) b.wire.down.push(forwarded.slice());
    const logSize = relay.logSize;
    flush(a, b);
    expect(relay.logSize).toBe(logSize);
    expectSame(a, b);
    expect(b.doc.text()).toBe('hello!');
  });

  it('integrates reordered frames and keeps the earlier update queued until its own ack', () => {
    const a = join(11, 'A');
    const b = join(12, 'B');
    a.doc.insert(5, ' w');
    a.doc.insert(7, 'o');
    expect(a.wire.kinds('up')).toEqual(['Update 1', 'Update 2']);
    a.wire.deliverUp(1); // the dependent update overtakes the one it builds on
    expect(relay.doc.pendingCount).toBe(1);
    a.wire.deliverDown(); // Ack 2
    expect(a.client.pendingUpdates).toBe(1);
    expect(a.client.synced).toBe(false);
    b.wire.deliverDown(); // the relay forwards the buffered part
    expect(b.doc.pendingCount).toBe(1);
    expect(verdictOf(a, b)).not.toBe('converged');

    a.wire.deliverUp(); // the update it depends on
    flush(a, b);
    expectSame(a, b);
    expect(b.doc.text()).toBe('hello wo');
  });

  it('recovers an update whose dependency was lost, after the acknowledgement times out', () => {
    const a = join(11, 'A');
    const b = join(12, 'B');
    a.doc.insert(5, ' w');
    a.doc.insert(7, 'o');
    a.wire.drop('up'); // the dependency
    flush(a, b);
    expect(relay.doc.pendingCount).toBe(1);
    expect(b.doc.pendingCount).toBe(1);
    expect(a.client.pendingUpdates).toBe(1);
    expect(verdictOf(a, b)).not.toBe('converged');

    // The periodic handshake resends what the relay lacks, then everyone integrates.
    tick(ACK_TIMEOUT_MS + RESYNC_MS);
    flush(a, b);
    expectSame(a, b);
    expect(b.doc.text()).toBe('hello wo');
  });

  it('is not converged when clients buffer different parts that depend on a lost insertion', () => {
    const a = join(11, 'A');
    const b = join(12, 'B');
    const c = join(13, 'C');
    c.doc.insert(5, 'x');
    c.doc.insert(6, 'y');
    c.doc.insert(7, 'z');
    c.wire.drop('up'); // C's first insertion never reaches the relay
    c.wire.deliverUp(); // y: buffered by the relay, forwarded
    c.wire.deliverUp(); // z: buffered by the relay, forwarded
    expect(relay.doc.pendingCount).toBe(2);
    expect(a.wire.kinds('down')).toEqual(['Update 2', 'Update 3']);
    a.wire.deliverDown(); // A gets y
    a.wire.drop('down'); // and loses z
    b.wire.drop('down'); // B loses y
    b.wire.deliverDown(); // and gets z
    // C leaves before anything repairs the loss.
    c.client.destroy();
    flush(a, b);

    expect(a.doc.pendingCount).toBe(1);
    expect(b.doc.pendingCount).toBe(1);
    expect(a.doc.text()).toBe(b.doc.text());
    expect(stateOf(a.doc)).toBe(stateOf(b.doc));
    expect(a.client.synced && b.client.synced).toBe(true);
    // Same visible items and the same number of buffered parts, yet different parts.
    expect(verdictOf(a, b)).not.toBe('converged');

    // The relay's Diff hands both every buffered part; the lost insertion never comes back.
    tick();
    flush(a, b);
    expect(a.doc.pendingCount).toBe(2);
    expect(verdictOf(a, b)).not.toBe('converged');
  });

  it('is not converged while the relay holds a deletion every broadcast of it lost', () => {
    const a = join(11, 'A');
    const b = join(12, 'B');
    const c = join(13, 'C');
    c.doc.delete(0, 1);
    flush(c); // reaches the relay and is acknowledged
    a.wire.drop('down');
    b.wire.drop('down');
    c.client.destroy();
    expect(relay.doc.text()).toBe('ello');
    expect(a.doc.text()).toBe('hello');
    expect(stateOf(a.doc)).toBe(stateOf(b.doc));
    expect(a.client.synced && b.client.synced).toBe(true);
    expect(verdictOf(a, b)).toBe('diverged');

    // The repair Diff carries only the deletion; it still counts as a change on the wire.
    tick();
    a.wire.deliverUp();
    const diff = decodeMessage(a.wire.down[0] ?? new Uint8Array());
    if (diff.type !== MessageType.Diff) throw new Error('expected a Diff');
    expect(diffChangesDoc(a.doc, diff.update)).toBe(true);
    flush(a, b);
    expectSame(a, b);
    // Once applied, the same Diff brings nothing new.
    expect(diffChangesDoc(a.doc, diff.update)).toBe(false);
  });

  it('does not settle a handshake whose Diff has a malformed state vector, and asks again', () => {
    const doc = new WasmTextDoc(11);
    created.push(doc);
    const wire = new ManualWire(relay, 'client-A');
    const client = new CrdtSyncClient(doc, {
      room: 'room',
      transport: wire.transport,
      ackTimeoutMs: () => ACK_TIMEOUT_MS,
      resyncIntervalMs: RESYNC_MS,
    });
    clients.push(client);
    wire.open();
    wire.deliverUp(); // Hello
    const real = wire.drop('down');
    if (real.type !== MessageType.Diff) throw new Error('expected a Diff');
    wire.inject({ ...real, stateVector: new Uint8Array([0x02, 0x01, 0x80]) });
    expect(() => wire.deliverDown()).not.toThrow();
    expect(client.synced).toBe(false);
    expect(doc.text()).toBe('');

    tick();
    expect(wire.kinds('up')).toEqual(['Hello']);
    flush({ doc, client, wire });
    expect(client.synced).toBe(true);
    expect(doc.text()).toBe('hello');
  });

  it('does not settle a handshake whose Diff update cannot be applied', () => {
    const a = join(11, 'A');
    // Same ids as the room's text with different content: decodes, but the document refuses it.
    const impostor = new WasmTextDoc(1);
    created.push(impostor);
    impostor.insert(0, 'HELLO');
    tick();
    a.wire.deliverUp(); // Hello
    const real = a.wire.drop('down');
    if (real.type !== MessageType.Diff) throw new Error('expected a Diff');
    a.wire.inject({ ...real, update: impostor.encodeUpdateSince() });
    a.wire.deliverDown();
    expect(a.client.synced).toBe(false);
    expect(a.doc.text()).toBe('hello');
    // Truncated bytes are refused the same way.
    a.wire.inject({ ...real, update: new Uint8Array([0x01, 0x05]) });
    expect(() => a.wire.deliverDown()).not.toThrow();
    expect(a.client.synced).toBe(false);

    tick();
    flush(a);
    expect(a.client.synced).toBe(true);
  });

  it('leaves the synced state and asks for a new handshake when a live update is refused', () => {
    const a = join(11, 'A');
    a.wire.inject({ type: MessageType.Update, ref: 9, update: new Uint8Array([0x01, 0x05]) });
    a.wire.deliverDown();
    expect(a.client.synced).toBe(false);
    expect(a.wire.kinds('up')).toEqual(['Hello']);
    flush(a);
    expect(a.client.synced).toBe(true);
  });
});
