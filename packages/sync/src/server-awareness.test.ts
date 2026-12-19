import * as encoding from 'lib0/encoding';
import { applyAwarenessUpdate, Awareness } from 'y-protocols/awareness';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { decodeMessage, encodeMessage, ErrorCode, MessageType, type Message } from './protocol.js';
import { MemoryUpdateLog, RoomHost, type RoomHostOptions } from './server.js';
import { waitFor } from './test-utils.js';

const DOC = 'doc';

/** An awareness update built by hand: `[clientId, clock, state JSON]` per entry. */
function awarenessBytes(...entries: [number, number, string][]): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, entries.length);
  for (const [id, clock, json] of entries) {
    encoding.writeVarUint(encoder, id);
    encoding.writeVarUint(encoder, clock);
    encoding.writeVarString(encoder, json);
  }
  return encoding.toUint8Array(encoder);
}

const state = (name: string) => JSON.stringify({ user: { name, color: '#6ea8ff' } });
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

describe('RoomHost awareness', () => {
  const hosts: RoomHost[] = [];
  afterEach(async () => {
    await Promise.all(hosts.splice(0).map((host) => host.close()));
  });

  function makeHost(options: Partial<RoomHostOptions> = {}) {
    const host = new RoomHost({ log: new MemoryUpdateLog(), idleRoomMs: 10, ...options });
    hosts.push(host);
    return host;
  }

  /** A connection driven by hand that mirrors the awareness it receives. */
  function peer(host: RoomHost) {
    const received: Message[] = [];
    const mirror = new Awareness(new Y.Doc());
    mirror.setLocalState(null);
    let closeCode: number | undefined;
    const handle = host.accept(
      DOC,
      {
        send: (frame) => {
          const message = decodeMessage(frame);
          received.push(message);
          if (message.type === MessageType.Awareness) {
            applyAwarenessUpdate(mirror, message.update, 'relay');
          }
        },
        close: (code) => (closeCode = code),
      },
      `peer-${Math.random()}`,
    );
    const send = (message: Message) => handle.receive(encodeMessage(message));
    return {
      received,
      mirror,
      handle,
      awareness: (update: Uint8Array) => send({ type: MessageType.Awareness, update }),
      hello: () =>
        send({
          type: MessageType.Hello,
          docId: DOC,
          token: '',
          stateVector: Y.encodeStateVector(new Y.Doc()),
        }),
      of: (type: number) => received.filter((message) => message.type === type),
      nameOf: (id: number) =>
        (mirror.getStates().get(id) as { user?: { name?: string } } | undefined)?.user?.name,
      get closeCode() {
        return closeCode;
      },
    };
  }

  async function room(options: Partial<RoomHostOptions> = {}, count = 2) {
    const host = makeHost(options);
    const peers = Array.from({ length: count }, () => peer(host));
    for (const p of peers) p.hello();
    await waitFor(() => peers.every((p) => p.of(MessageType.Diff).length === 1));
    return { host, peers };
  }

  it('closes a connection that sends an awareness state over the size limit', async () => {
    const { peers } = await room({ maxAwarenessStateBytes: 256 });
    const [a, b] = peers as [ReturnType<typeof peer>, ReturnType<typeof peer>];
    a.awareness(awarenessBytes([7, 1, JSON.stringify({ user: { name: 'x'.repeat(300) } })]));
    await waitFor(() => a.closeCode !== undefined);
    expect(a.closeCode).toBe(4000 + ErrorCode.TooLarge);
    expect(b.of(MessageType.Awareness)).toEqual([]);
  });

  it('refuses an awareness message that is larger than its entries could be', async () => {
    const { peers } = await room({ maxAwarenessStateBytes: 64 });
    const a = peers[0]!;
    // Over the message bound before any parsing: refused before it is queued.
    a.awareness(new Uint8Array(4 * (64 + 24) + 9));
    expect(a.closeCode).toBe(4000 + ErrorCode.TooLarge);
  });

  it('applies nothing of a multi-entry update with one malformed entry', async () => {
    const { host, peers } = await room();
    const [a, b] = peers as [ReturnType<typeof peer>, ReturnType<typeof peer>];
    a.awareness(awarenessBytes([7, 1, state('Ada')], [8, 1, '{not json']));
    await waitFor(() => a.closeCode !== undefined);
    expect(a.closeCode).toBe(4000 + ErrorCode.BadMessage);
    expect(b.of(MessageType.Awareness)).toEqual([]);
    // A later member sees no ghost state for the valid first entry either.
    const c = peer(host);
    c.hello();
    await waitFor(() => c.of(MessageType.Diff).length === 1);
    await tick();
    expect(c.of(MessageType.Awareness)).toEqual([]);
  });

  it('refuses states that are not objects, too many entries and trailing bytes', async () => {
    for (const update of [
      awarenessBytes([7, 1, '"just a string"']),
      awarenessBytes([7, 1, '[1,2]']),
      awarenessBytes([1, 1, '{}'], [2, 1, '{}'], [3, 1, '{}'], [4, 1, '{}'], [5, 1, '{}']),
      Uint8Array.of(...awarenessBytes([7, 1, state('Ada')]), 0),
    ]) {
      const { peers } = await room();
      const [a, b] = peers as [ReturnType<typeof peer>, ReturnType<typeof peer>];
      a.awareness(update);
      await waitFor(() => a.closeCode !== undefined);
      expect([4000 + ErrorCode.BadMessage, 4000 + ErrorCode.TooLarge]).toContain(a.closeCode);
      expect(b.of(MessageType.Awareness)).toEqual([]);
    }
  });

  it('throttles a fast sender and still delivers its latest state', async () => {
    const rejected: string[] = [];
    const { peers } = await room({
      awarenessBurst: 2,
      awarenessPerSecond: 20,
      observer: { rejected: (reason) => rejected.push(reason) },
    });
    const [a, b] = peers as [ReturnType<typeof peer>, ReturnType<typeof peer>];
    for (let clock = 1; clock <= 10; clock++)
      a.awareness(awarenessBytes([7, clock, state(`v${clock}`)]));
    await tick(5);
    // The burst passes; the rest is held back and coalesced into one later message.
    expect(b.of(MessageType.Awareness).length).toBe(2);
    await waitFor(() => b.nameOf(7) === 'v10');
    expect(b.of(MessageType.Awareness).length).toBe(3);
    expect(rejected.filter((reason) => reason === 'awareness_throttled').length).toBe(8);
    expect(a.closeCode).toBeUndefined();
  });

  it('requires a fresh presence announcement after a half-open connection closes', async () => {
    const { host, peers } = await room();
    const [old, watcher] = peers as [ReturnType<typeof peer>, ReturnType<typeof peer>];
    old.awareness(awarenessBytes([7, 3, state('Ada')]));
    await waitFor(() => watcher.nameOf(7) === 'Ada');

    // The client reconnected; the relay still holds its previous connection.
    const fresh = peer(host);
    fresh.hello();
    await waitFor(() => fresh.of(MessageType.Diff).length === 1);
    fresh.awareness(awarenessBytes([7, 4, state('Ada again')]));
    await tick();
    expect(watcher.nameOf(7)).toBe('Ada');

    old.handle.closed();
    await tick();
    expect(watcher.mirror.getStates().has(7)).toBe(false);

    // A new announcement after release can claim the id.
    fresh.awareness(awarenessBytes([7, 5, state('Ada 3')]));
    await waitFor(() => watcher.nameOf(7) === 'Ada 3');
    fresh.handle.closed();
    await waitFor(() => !watcher.mirror.getStates().has(7));
  });

  it('discards a conflicting presence announcement even when the sender is throttled', async () => {
    const { host, peers } = await room({ awarenessBurst: 1, awarenessPerSecond: 10 });
    const [old, watcher] = peers as [ReturnType<typeof peer>, ReturnType<typeof peer>];
    old.awareness(awarenessBytes([7, 3, state('Ada')]));
    await waitFor(() => watcher.nameOf(7) === 'Ada');
    const fresh = peer(host);
    fresh.hello();
    await waitFor(() => fresh.of(MessageType.Diff).length === 1);
    fresh.awareness(awarenessBytes([8, 1, state('Bo')]));
    await waitFor(() => watcher.nameOf(8) === 'Bo');

    fresh.awareness(awarenessBytes([7, 4, state('Ada again')]));
    await tick();
    old.handle.closed();
    await tick(130);
    expect(watcher.mirror.getStates().has(7)).toBe(false);
  });

  it('requires a fresh presence announcement after the owner withdraws', async () => {
    const { host, peers } = await room();
    const [owner, watcher] = peers as [ReturnType<typeof peer>, ReturnType<typeof peer>];
    owner.awareness(awarenessBytes([7, 1, state('Ada')]));
    await waitFor(() => watcher.nameOf(7) === 'Ada');
    const claimant = peer(host);
    claimant.hello();
    await waitFor(() => claimant.of(MessageType.Diff).length === 1);
    claimant.awareness(awarenessBytes([7, 5, state('Claimed')]));
    owner.awareness(awarenessBytes([7, 2, 'null']));
    await tick();
    expect(watcher.mirror.getStates().has(7)).toBe(false);
    claimant.awareness(awarenessBytes([7, 6, state('Claimed')]));
    await waitFor(() => watcher.nameOf(7) === 'Claimed');
  });

  it('does not remember a clock for a removal of an id nobody owns', async () => {
    const { peers } = await room();
    const [a, b] = peers as [ReturnType<typeof peer>, ReturnType<typeof peer>];
    a.awareness(awarenessBytes([7, 50, 'null']));
    a.awareness(awarenessBytes([7, 1, state('Ada')]));
    await waitFor(() => b.nameOf(7) === 'Ada');
  });

  it('forgets the clocks of removed clients after the retention time and beyond the cap', async () => {
    const remembered = await room({ awarenessRetentionMs: 60_000 });
    const [a, b] = remembered.peers as [ReturnType<typeof peer>, ReturnType<typeof peer>];
    a.awareness(awarenessBytes([7, 5, state('Ada')]));
    a.awareness(awarenessBytes([7, 6, 'null']));
    await waitFor(() => b.of(MessageType.Awareness).length === 2);
    // A replay with an old clock is refused while the removal is remembered.
    a.awareness(awarenessBytes([7, 2, state('Replay')]));
    await tick();
    expect(b.mirror.getStates().has(7)).toBe(false);
    expect(b.of(MessageType.Awareness).length).toBe(2);

    const forgetful = await room({ awarenessRetentionMs: 0 });
    const [c, d] = forgetful.peers as [ReturnType<typeof peer>, ReturnType<typeof peer>];
    c.awareness(awarenessBytes([7, 5, state('Ada')]));
    c.awareness(awarenessBytes([7, 6, 'null']));
    await waitFor(() => d.of(MessageType.Awareness).length === 2);
    await tick(5);
    c.awareness(awarenessBytes([7, 1, state('Back')]));
    await waitFor(() => d.of(MessageType.Awareness).length === 3);

    const capped = await room({ maxRetainedAwareness: 1 });
    const [e, f] = capped.peers as [ReturnType<typeof peer>, ReturnType<typeof peer>];
    for (const id of [11, 12]) {
      e.awareness(awarenessBytes([id, 5, state(`#${id}`)]));
      e.awareness(awarenessBytes([id, 6, 'null']));
    }
    await waitFor(() => f.of(MessageType.Awareness).length === 4);
    // The next update prunes: only the latest removal (12) is still remembered.
    e.awareness(awarenessBytes([11, 1, state('Eleven')]));
    await waitFor(() => f.of(MessageType.Awareness).length === 5);
    e.awareness(awarenessBytes([12, 1, state('Twelve')]));
    await tick();
    expect(f.of(MessageType.Awareness).length).toBe(5);
  });
});
