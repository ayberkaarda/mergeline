import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { SimulatedLink, type LinkConditions } from './memory-transport.js';
import { decodeMessage, ErrorCode, MessageType } from './protocol.js';
import { SyncProvider, type SyncError, type SyncProviderOptions } from './provider.js';
import { MemoryQueueStore } from './queue.js';
import { MemoryUpdateLog, RoomHost, type RoomHostOptions } from './server.js';
import { prng, waitFor } from './test-utils.js';

const DOC = 'doc-1';
const FAST_BACKOFF = { baseMs: 5, maxMs: 40 };

describe('SyncProvider with RoomHost over a simulated link', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  function setup(hostOptions: Partial<RoomHostOptions> = {}) {
    const log = new MemoryUpdateLog();
    const host = new RoomHost({ log, idleRoomMs: 20, ...hostOptions });
    cleanups.push(() => host.close());

    function client(
      options: SyncProviderOptions & { conditions?: Partial<LinkConditions>; seed?: number } = {},
      doc = new Y.Doc(),
    ) {
      const { conditions, seed, ...providerOptions } = options;
      const link = new SimulatedLink({
        accept: (socket) => host.accept(DOC, socket, `peer-${doc.clientID}`),
        ...(seed === undefined ? {} : { random: prng(seed) }),
        ...conditions,
      });
      const provider = new SyncProvider(doc, DOC, link.transport, {
        backoff: FAST_BACKOFF,
        ...providerOptions,
      });
      const errors: SyncError[] = [];
      provider.on('error', (error) => errors.push(error));
      cleanups.push(() => provider.destroyAsync());
      return { doc, text: doc.getText('t'), provider, link, errors };
    }
    return { log, host, client };
  }

  it('converges two clients after concurrent edits', async () => {
    const { client } = setup();
    const a = client();
    const b = client();
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);
    a.text.insert(0, 'hello ');
    b.text.insert(0, 'world ');
    await waitFor(() => a.text.toString() === b.text.toString() && a.text.length === 12);
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);
    expect(a.provider.pendingUpdates).toBe(0);
  });

  it('reports status transitions', async () => {
    const { client } = setup();
    const a = client({ connect: false });
    const seen: string[] = [];
    a.provider.on('status', (status) => seen.push(status));
    expect(a.provider.status).toBe('offline');
    a.provider.connect();
    await a.provider.whenSynced();
    a.text.insert(0, 'x');
    await waitFor(() => seen.at(-1) === 'synced' && seen.includes('syncing'));
    a.provider.disconnect();
    await waitFor(() => a.provider.status === 'offline');
    expect(seen).toEqual(['connecting', 'online', 'synced', 'syncing', 'synced', 'offline']);
  });

  it('merges edits made offline on both sides once the cable is back', async () => {
    const { client } = setup();
    const a = client();
    const b = client();
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);
    a.text.insert(0, 'The cat');
    await waitFor(() => b.text.toString() === 'The cat');

    a.link.setOnline(false);
    await waitFor(() => a.provider.status === 'offline');
    a.text.insert(4, 'fast ');
    b.text.insert(4, 'very ');
    await waitFor(() => a.provider.pendingUpdates > 0);

    a.link.setOnline(true);
    await waitFor(() => a.provider.synced && b.provider.synced && a.provider.pendingUpdates === 0);
    await waitFor(() => a.text.toString() === b.text.toString());
    expect(a.text.toString()).toMatch(/^The (fast very |very fast )cat$/);
  });

  it('catches up a late joiner from the log after the room was evicted', async () => {
    const { client, host, log } = setup({ compactAfterUpdates: 3 });
    const a = client();
    await a.provider.whenSynced();
    for (const word of ['one ', 'two ', 'three ', 'four ']) {
      a.text.insert(a.text.length, word);
      await a.provider.whenSynced();
    }
    await a.provider.destroyAsync();
    // The room empties, is evicted and compacted into a snapshot.
    await waitFor(() => host.roomCount === 0 && log.size(DOC) === 0, 2_000, 'compaction');
    expect(await log.latestSnapshot(DOC)).toBeDefined();

    const late = client();
    await late.provider.whenSynced();
    expect(late.text.toString()).toBe('one two three four ');
  });

  it('keeps unacknowledged edits in a persistent queue across a restart', async () => {
    const { client } = setup();
    const queue = new MemoryQueueStore();
    const close = queue.close.bind(queue);
    queue.close = () => Promise.resolve(); // keep it alive for the second provider
    cleanups.push(close);

    const first = client({ queue, conditions: { online: false } });
    first.text.insert(0, 'offline edit');
    await waitFor(() => first.provider.pendingUpdates === 1);
    await first.provider.destroyAsync();
    expect(await queue.load()).toHaveLength(1);

    // A fresh document (as after a reload without local persistence) restores the edit from
    // the queue and delivers it.
    const second = client({ queue });
    await second.provider.ready;
    expect(second.text.toString()).toBe('offline edit');
    await second.provider.whenSynced();
    await waitFor(() => second.provider.pendingUpdates === 0);
    expect(await queue.load()).toEqual([]);

    const reader = client();
    await reader.provider.whenSynced();
    expect(reader.text.toString()).toBe('offline edit');
  });

  it('merges a long offline queue into a single entry', async () => {
    const { client } = setup();
    const a = client({ maxQueueEntries: 10, conditions: { online: false } });
    for (let i = 0; i < 25; i++) a.text.insert(a.text.length, `${i},`);
    await waitFor(() => a.provider.pendingUpdates > 0 && a.provider.pendingUpdates <= 10);
    a.link.setOnline(true);
    a.provider.disconnect();
    a.provider.connect();
    await a.provider.whenSynced();
    const b = client();
    await b.provider.whenSynced();
    expect(b.text.toString()).toBe(a.text.toString());
  });

  it('sends a large offline delta in chunks', async () => {
    const { client } = setup({ maxMessageBytes: 8 << 20 });
    const a = client({ conditions: { online: false }, maxFrameBytes: 64 * 1024 });
    const big = 'x'.repeat(1_500_000);
    a.text.insert(0, big);
    a.link.setOnline(true);
    a.provider.disconnect();
    a.provider.connect();
    await a.provider.whenSynced();
    expect(a.link.stats.framesUp).toBeGreaterThan(20);

    const b = client({ maxFrameBytes: 64 * 1024 });
    await b.provider.whenSynced();
    expect(b.text.length).toBe(big.length);
  });

  it('shares awareness and removes a peer when it goes offline', async () => {
    const { client } = setup();
    const a = client();
    const b = client();
    a.provider.awareness.setLocalStateField('user', { name: 'Ada' });
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);
    await waitFor(
      () =>
        (b.provider.awareness.getStates().get(a.doc.clientID) as { user?: { name: string } })?.user
          ?.name === 'Ada',
    );
    b.provider.awareness.setLocalStateField('user', { name: 'Bob' });
    const clockOfB = (awareness: typeof a.provider.awareness) =>
      awareness.meta.get(b.doc.clientID)?.clock;
    // A holds B's latest state, so B has nothing newer to send while A is away.
    await waitFor(
      () =>
        a.provider.awareness.getStates().has(b.doc.clientID) &&
        clockOfB(a.provider.awareness) === clockOfB(b.provider.awareness),
    );

    a.link.setOnline(false);
    await waitFor(() => !b.provider.awareness.getStates().has(a.doc.clientID));
    // A also forgets everyone else while it is offline.
    expect(a.provider.awareness.getStates().has(b.doc.clientID)).toBe(false);

    a.link.setOnline(true);
    await waitFor(() => b.provider.awareness.getStates().has(a.doc.clientID));
    // Back online, A sees B again although B's state (and its clock) did not change meanwhile.
    await waitFor(
      () =>
        (a.provider.awareness.getStates().get(b.doc.clientID) as { user?: { name: string } })?.user
          ?.name === 'Bob',
    );
  });

  it('forgets the clocks of peers that left earlier when it goes offline', async () => {
    const { client } = setup();
    const a = client();
    const b = client();
    b.provider.awareness.setLocalStateField('user', { name: 'Bob' });
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);
    await waitFor(() => a.provider.awareness.getStates().has(b.doc.clientID));
    // B withdraws its state: A keeps only B's clock, no state.
    b.provider.awareness.setLocalState(null);
    await waitFor(() => !a.provider.awareness.getStates().has(b.doc.clientID));
    expect(a.provider.awareness.meta.has(b.doc.clientID)).toBe(true);

    a.link.setOnline(false);
    await waitFor(() => a.provider.status === 'offline');
    // A client the relay forgot may come back with a lower clock: nothing may refuse it.
    expect(a.provider.awareness.meta.has(b.doc.clientID)).toBe(false);
    expect(a.provider.awareness.meta.has(a.doc.clientID)).toBe(true);
  });

  it('reconnects with backoff while the network is down', async () => {
    const { client } = setup();
    const a = client({ conditions: { online: false }, backoff: { baseMs: 10, maxMs: 10 } });
    await waitFor(() => a.link.stats.connections === 0 && a.provider.status === 'offline');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(a.provider.status).toBe('offline');
    a.link.setOnline(true);
    await a.provider.whenSynced();
    expect(a.link.stats.connections).toBe(1);
  });

  it('rejects a bad token and retries with a fresh one', async () => {
    const { client } = setup({ authorize: (_doc, token) => token === 'good' });
    let calls = 0;
    const a = client({ token: () => (++calls === 1 ? 'bad' : 'good') });
    await a.provider.whenSynced();
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(a.errors.map((error) => error.code)).toContain(ErrorCode.Unauthorized);
  });

  it('converges under latency, jitter and packet loss', async () => {
    const { client } = setup();
    const lossy = {
      latencyMs: 5,
      jitterMs: 10,
      dropRate: 0.15,
    };
    const options = { ackTimeoutMs: 150, resyncIntervalMs: 100 };
    const a = client({ ...options, conditions: lossy, seed: 11 });
    const b = client({ ...options, conditions: lossy, seed: 12 });
    const c = client({ ...options, seed: 13 });
    const random = prng(99);
    const clients = [a, b, c];
    for (let i = 0; i < 60; i++) {
      const target = clients[Math.floor(random() * clients.length)]!;
      const pos = Math.floor(random() * (target.text.length + 1));
      if (target.text.length > 0 && random() < 0.25) {
        target.text.delete(Math.min(pos, target.text.length - 1), 1);
      } else {
        target.text.insert(pos, String.fromCharCode(97 + (i % 26)));
      }
      if (i % 10 === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    a.link.set({ dropRate: 0 });
    b.link.set({ dropRate: 0 });
    await waitFor(
      () =>
        a.text.toString() === c.text.toString() &&
        b.text.toString() === c.text.toString() &&
        clients.every((x) => x.provider.synced && x.provider.pendingUpdates === 0),
      15_000,
      'convergence',
    );
  }, 20_000);

  it('keeps an update whose frame was lost even when a later one is acknowledged', async () => {
    const log = new MemoryUpdateLog();
    const host = new RoomHost({ log });
    cleanups.push(() => host.close());
    let updates = 0;
    const link = new SimulatedLink({
      accept: (socket) => {
        const handle = host.accept(DOC, socket, 'lossy');
        return {
          // Drop the first live Update on its way to the relay.
          receive: (frame) => {
            if (decodeMessage(frame).type === MessageType.Update && ++updates === 1) return;
            handle.receive(frame);
          },
          closed: () => handle.closed(),
        };
      },
    });
    const doc = new Y.Doc();
    const provider = new SyncProvider(doc, DOC, link.transport, { ackTimeoutMs: 200 });
    cleanups.push(() => provider.destroyAsync());
    await provider.whenSynced();
    doc.getText('t').insert(0, 'one ');
    await waitFor(() => provider.pendingUpdates === 1 && updates === 1);
    doc.getText('t').insert(4, 'two');
    // The second update is acknowledged, the first is not: it must stay queued.
    await waitFor(() => log.size(DOC) === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(provider.pendingUpdates).toBe(1);
    // The ack timeout replaces the connection and the handshake delivers the lost edit.
    await waitFor(() => provider.synced && provider.pendingUpdates === 0, 3_000);
    const reader = new Y.Doc();
    const check = new SyncProvider(
      reader,
      DOC,
      new SimulatedLink({
        accept: (socket) => host.accept(DOC, socket, 'reader'),
      }).transport,
    );
    cleanups.push(() => check.destroyAsync());
    await check.whenSynced();
    expect(reader.getText('t').toString()).toBe('one two');
  });

  it('reads a timeout given as a function each time it arms a timer', async () => {
    const log = new MemoryUpdateLog();
    const host = new RoomHost({ log });
    cleanups.push(() => host.close());
    let updates = 0;
    const link = new SimulatedLink({
      accept: (socket) => {
        const handle = host.accept(DOC, socket, 'lossy');
        return {
          receive: (frame) => {
            if (decodeMessage(frame).type === MessageType.Update && ++updates === 1) return;
            handle.receive(frame);
          },
          closed: () => handle.closed(),
        };
      },
    });
    let reads = 0;
    const doc = new Y.Doc();
    const provider = new SyncProvider(doc, DOC, link.transport, {
      ackTimeoutMs: () => {
        reads++;
        return 150;
      },
    });
    cleanups.push(() => provider.destroyAsync());
    await provider.whenSynced();
    doc.getText('t').insert(0, 'lost once');
    await waitFor(() => provider.synced && provider.pendingUpdates === 0 && updates >= 2, 3_000);
    expect(reads).toBeGreaterThan(0);
    expect(log.size(DOC)).toBe(1);
  });

  it('does not resend acknowledged deletions on a periodic re-handshake', async () => {
    const host = new RoomHost({ log: new MemoryUpdateLog() });
    cleanups.push(() => host.close());
    const sentUpdates: number[] = [];
    const link = new SimulatedLink({
      accept: (socket) => host.accept(DOC, socket, 'idle'),
      onFrame: (frame) => {
        if (frame.direction === 'up' && decodeMessage(frame.frame).type === MessageType.Update) {
          sentUpdates.push(frame.sentAt);
        }
      },
    });
    const doc = new Y.Doc();
    const provider = new SyncProvider(doc, DOC, link.transport, { resyncIntervalMs: 20 });
    cleanups.push(() => provider.destroyAsync());
    await provider.whenSynced();
    doc.getText('t').insert(0, 'abc');
    doc.getText('t').delete(1, 1);
    await waitFor(() => provider.synced && provider.pendingUpdates === 0);
    const before = sentUpdates.length;
    let handshakes = 0;
    const hellos = link.stats.framesUp;
    await waitFor(() => (handshakes = link.stats.framesUp - hellos) >= 5, 3_000, 'handshakes');
    expect(handshakes).toBeGreaterThanOrEqual(5);
    expect(sentUpdates.length).toBe(before);
    expect(provider.status).toBe('synced');
  });

  it('stays synced while a periodic re-handshake is unanswered', async () => {
    const host = new RoomHost({ log: new MemoryUpdateLog() });
    cleanups.push(() => host.close());
    let diffs = 0;
    const link = new SimulatedLink({
      accept: (socket) =>
        host.accept(
          DOC,
          {
            // Answer the first handshake only: every later Diff is lost.
            send: (frame) => {
              if (decodeMessage(frame).type === MessageType.Diff && ++diffs > 1) return;
              socket.send(frame);
            },
            close: (code, reason) => socket.close(code, reason),
          },
          'quiet',
        ),
    });
    const doc = new Y.Doc();
    const provider = new SyncProvider(doc, DOC, link.transport, {
      resyncIntervalMs: 20,
      ackTimeoutMs: 10_000,
    });
    cleanups.push(() => provider.destroyAsync());
    await provider.whenSynced();
    await waitFor(() => diffs > 1, 2_000, 'an unanswered re-handshake');
    doc.getText('t').insert(0, 'acknowledged while the re-handshake is out');
    await waitFor(() => provider.pendingUpdates === 0, 2_000, 'acknowledgement');
    await waitFor(() => provider.status === 'synced', 2_000, 'synced');
  });

  it('keeps the queues of two tabs apart in a shared store', async () => {
    const { client } = setup();
    const queue = new MemoryQueueStore();
    queue.close = () => Promise.resolve();
    const tabA = client({ queue, conditions: { online: false } });
    const tabB = client({ queue, conditions: { online: false } }, new Y.Doc());
    tabA.text.insert(0, 'from A');
    tabB.text.insert(0, 'from B');
    await waitFor(() => tabA.provider.pendingUpdates === 1 && tabB.provider.pendingUpdates === 1);
    const stored = await queue.load();
    expect(stored).toHaveLength(2);
    expect(new Set(stored.map((entry) => entry.writer)).size).toBe(2);

    // A third tab adopts both entries after the others closed, and delivers them.
    await tabA.provider.destroyAsync();
    await tabB.provider.destroyAsync();
    const tabC = client({ queue });
    await tabC.provider.whenSynced();
    await waitFor(() => tabC.provider.pendingUpdates === 0);
    expect(await queue.load()).toEqual([]);
    expect(tabC.text.toString()).toMatch(/from A/);
    expect(tabC.text.toString()).toMatch(/from B/);
  });

  it('keeps a merged queue row until every update in it is acknowledged', async () => {
    const log = new MemoryUpdateLog();
    const host = new RoomHost({ log });
    cleanups.push(() => host.close());
    let updates = 0;
    const link = new SimulatedLink({
      latencyMs: 20,
      accept: (socket) => {
        const handle = host.accept(DOC, socket, 'merge');
        return {
          receive: (frame) => {
            if (decodeMessage(frame).type === MessageType.Update && ++updates === 1) return;
            handle.receive(frame);
          },
          closed: () => handle.closed(),
        };
      },
    });
    const queue = new MemoryQueueStore();
    const doc = new Y.Doc();
    const provider = new SyncProvider(doc, DOC, link.transport, {
      queue,
      maxQueueEntries: 2,
      ackTimeoutMs: 10_000,
    });
    cleanups.push(() => provider.destroyAsync());
    await provider.whenSynced();
    const text = doc.getText('t');
    text.insert(0, 'A');
    text.insert(1, 'B');
    text.insert(2, 'C');
    // B and C are acknowledged, A (lost) is not: the merged row must survive.
    await waitFor(() => log.size(DOC) === 2);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const rows = await queue.load();
    expect(rows).toHaveLength(1);
    const restored = new Y.Doc();
    Y.applyUpdate(restored, rows[0]!.update);
    expect(restored.getText('t').toString()).toContain('A');
  });

  it('retries failed queue writes and cleanups, and still reaches synced', async () => {
    const { client } = setup();
    const queue = new MemoryQueueStore();
    const append = queue.append.bind(queue);
    const remove = queue.remove.bind(queue);
    let failAppend = true;
    let failRemove = true;
    queue.append = (entry) => {
      if (failAppend) {
        failAppend = false;
        return Promise.reject(new Error('quota'));
      }
      return append(entry);
    };
    queue.remove = (keys) => {
      if (failRemove) {
        failRemove = false;
        return Promise.reject(new Error('busy'));
      }
      return remove(keys);
    };
    const a = client({ queue, conditions: { online: false } });
    a.text.insert(0, 'x');
    await waitFor(() => a.provider.queueFailed);
    a.text.insert(1, 'y');
    await waitFor(() => !a.provider.queueFailed);
    expect(await queue.load()).toHaveLength(2);

    a.link.setOnline(true);
    await a.provider.whenSynced();
    // The first cleanup failed, but the status still settled; the next one removes the rows.
    expect((await queue.load()).length).toBeGreaterThan(0);
    a.text.insert(2, 'z');
    await waitFor(() => a.provider.synced && a.provider.pendingUpdates === 0);
    let rows = await queue.load();
    for (let i = 0; i < 100 && rows.length > 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      rows = await queue.load();
    }
    expect(rows).toEqual([]);
  });
});
