import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { decodeMessage, encodeMessage, ErrorCode, MessageType, type Message } from './protocol.js';
import { MemoryUpdateLog, RoomHost, type RoomHostOptions, type UpdateLog } from './server.js';
import { prng, waitFor } from './test-utils.js';

const DOC = 'doc';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function textUpdate(text: string, doc = new Y.Doc()): Uint8Array {
  doc.getText('t').insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

describe('RoomHost', () => {
  const hosts: RoomHost[] = [];
  afterEach(async () => {
    await Promise.all(hosts.splice(0).map((host) => host.close()));
  });

  function makeHost(options: Partial<RoomHostOptions> & { log?: UpdateLog } = {}) {
    const host = new RoomHost({ log: new MemoryUpdateLog(), idleRoomMs: 10, ...options });
    hosts.push(host);
    return host;
  }

  /** A connection driven by hand: frames in, decoded messages out. */
  function peer(host: RoomHost, docId = DOC, options: { refuseUpdates?: boolean } = {}) {
    const received: Message[] = [];
    let closeCode: number | undefined;
    const handle = host.accept(
      docId,
      {
        send: (frame) => {
          const message = decodeMessage(frame);
          // A socket that refuses a frame, as the relay does for a consumer that is too slow.
          if (options.refuseUpdates && message.type === MessageType.Update) return false;
          received.push(message);
        },
        close: (code) => (closeCode = code),
      },
      `peer-${Math.random()}`,
    );
    const send = (message: Message) => handle.receive(encodeMessage(message));
    return {
      received,
      send,
      handle,
      get closeCode() {
        return closeCode;
      },
      hello: (token = '', stateVector = Y.encodeStateVector(new Y.Doc())) =>
        send({ type: MessageType.Hello, docId, token, stateVector }),
      of: (type: number) => received.filter((message) => message.type === type),
    };
  }

  it('acknowledges a duplicate only after the original append committed', async () => {
    const gate = deferred<number>();
    const log = new MemoryUpdateLog();
    let appends = 0;
    const host = makeHost({
      log: {
        ...bind(log),
        appendUpdate: () => (++appends === 1 ? gate.promise : Promise.resolve(2)),
      },
    });
    const a = peer(host);
    const b = peer(host);
    a.hello();
    b.hello();
    await waitFor(() => a.of(MessageType.Diff).length === 1 && b.of(MessageType.Diff).length === 1);

    const update = textUpdate('hi');
    a.send({ type: MessageType.Update, ref: 1, update });
    b.send({ type: MessageType.Update, ref: 1, update });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(b.of(MessageType.Ack)).toEqual([]);

    // The first append fails: nobody may have been told the update is stored.
    gate.reject(new Error('disk full'));
    await waitFor(() => a.closeCode !== undefined && b.closeCode !== undefined);
    expect(a.of(MessageType.Ack)).toEqual([]);
    expect(b.of(MessageType.Ack)).toEqual([]);
    expect(b.of(MessageType.Error)).toMatchObject([{ code: ErrorCode.Storage }]);
  });

  it('never shows uncommitted state in a Diff', async () => {
    const gate = deferred<number>();
    const host = makeHost({
      log: { ...bind(new MemoryUpdateLog()), appendUpdate: () => gate.promise },
    });
    const writer = peer(host);
    writer.hello();
    await waitFor(() => writer.of(MessageType.Diff).length === 1);
    writer.send({ type: MessageType.Update, ref: 1, update: textUpdate('pending') });
    await new Promise((resolve) => setTimeout(resolve, 10));

    const reader = peer(host);
    reader.hello();
    await waitFor(() => reader.of(MessageType.Diff).length === 1);
    const diff = reader.of(MessageType.Diff)[0]!;
    if (diff.type !== MessageType.Diff) throw new Error('expected Diff');
    const replica = new Y.Doc();
    Y.applyUpdate(replica, diff.update);
    expect(replica.getText('t').toString()).toBe('');
    gate.resolve(1);
    await waitFor(() => reader.of(MessageType.Update).length === 1);
  });

  it('treats a synchronously throwing append as a storage failure', async () => {
    const host = makeHost({
      log: {
        ...bind(new MemoryUpdateLog()),
        appendUpdate: () => {
          throw new Error('SQLITE_FULL');
        },
      },
    });
    const a = peer(host);
    a.hello();
    await waitFor(() => a.of(MessageType.Diff).length === 1);
    a.send({ type: MessageType.Update, ref: 1, update: textUpdate('x') });
    await waitFor(() => a.closeCode === 4000 + ErrorCode.Storage);
    expect(a.of(MessageType.Ack)).toEqual([]);

    // The room was dropped and rebuilds from storage without the lost update.
    const b = peer(host);
    b.hello();
    await waitFor(() => b.of(MessageType.Diff).length === 1);
  });

  it('reopens an evicted document only after its compaction finished', async () => {
    const memory = new MemoryUpdateLog();
    const calls: string[] = [];
    const snapshotGate = deferred();
    const host = makeHost({
      compactAfterUpdates: 1,
      log: {
        ...bind(memory),
        putSnapshot: async (...args) => {
          calls.push('putSnapshot');
          await snapshotGate.promise;
          return memory.putSnapshot(...args);
        },
        pruneUpdates: async (...args) => {
          calls.push('pruneUpdates');
          return memory.pruneUpdates(...args);
        },
        latestSnapshot: async (docId) => {
          calls.push('latestSnapshot');
          return memory.latestSnapshot(docId);
        },
      },
    });
    const a = peer(host);
    a.hello();
    await waitFor(() => a.of(MessageType.Diff).length === 1);
    a.send({ type: MessageType.Update, ref: 1, update: textUpdate('kept') });
    await waitFor(() => a.of(MessageType.Ack).length === 1);
    a.handle.closed();
    await waitFor(() => calls.includes('putSnapshot'));

    const b = peer(host);
    b.hello();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(b.of(MessageType.Diff)).toEqual([]);
    snapshotGate.resolve();
    await waitFor(() => b.of(MessageType.Diff).length === 1);
    expect(calls).toEqual(['latestSnapshot', 'putSnapshot', 'pruneUpdates', 'latestSnapshot']);
    const diff = b.of(MessageType.Diff)[0]!;
    if (diff.type !== MessageType.Diff) throw new Error('expected Diff');
    const replica = new Y.Doc();
    Y.applyUpdate(replica, diff.update);
    expect(replica.getText('t').toString()).toBe('kept');
  });

  it('fails hydration on an unreadable stored update and keeps the log', async () => {
    const log = new MemoryUpdateLog();
    await log.appendUpdate(DOC, textUpdate('ok'));
    await log.appendUpdate(DOC, Uint8Array.of(1, 1, 200, 200, 200, 7));
    const host = makeHost({ log, compactAfterUpdates: 1 });
    const a = peer(host);
    a.hello();
    await waitFor(() => a.closeCode === 4000 + ErrorCode.Storage);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(log.size(DOC)).toBe(2);
    expect(host.roomCount).toBe(0);
  });

  it('evicts a room whose only joiner left during hydration', async () => {
    const gate = deferred();
    const memory = new MemoryUpdateLog();
    const host = makeHost({
      log: {
        ...bind(memory),
        latestSnapshot: async (docId) => {
          await gate.promise;
          return memory.latestSnapshot(docId);
        },
      },
    });
    const a = peer(host);
    a.hello();
    await new Promise((resolve) => setTimeout(resolve, 5));
    a.handle.closed();
    gate.resolve();
    await waitFor(() => host.roomCount === 0, 1_000, 'eviction');
  });

  it('caps resident rooms', async () => {
    const host = makeHost({ maxRooms: 1 });
    const a = peer(host, 'one');
    a.hello();
    await waitFor(() => a.of(MessageType.Diff).length === 1);
    const b = peer(host, 'two');
    b.hello();
    await waitFor(() => b.closeCode === 4000 + ErrorCode.Overloaded);
  });

  it('ends a session when its token expires unless a new Hello renews it', async () => {
    const host = makeHost({
      authorize: (_docId, token) =>
        token === 'short' ? { expiresAt: Date.now() + 40 } : { expiresAt: Date.now() + 60_000 },
    });
    const renewed = peer(host);
    renewed.hello('short');
    await waitFor(() => renewed.of(MessageType.Diff).length === 1);
    renewed.hello('long');
    const expiring = peer(host);
    expiring.hello('short');
    await waitFor(() => expiring.closeCode === 4000 + ErrorCode.Unauthorized);
    expect(renewed.closeCode).toBeUndefined();
  });

  it('refuses awareness updates for client ids owned by another connection', async () => {
    const host = makeHost();
    const a = peer(host);
    const b = peer(host);
    a.hello();
    b.hello();
    await waitFor(() => b.of(MessageType.Diff).length === 1);

    const alice = new Awareness(new Y.Doc());
    alice.setLocalState({ name: 'Ada' });
    a.send({
      type: MessageType.Awareness,
      update: encodeAwarenessUpdate(alice, [alice.clientID]),
    });
    await waitFor(() => b.of(MessageType.Awareness).length === 1);

    // B replays Ada's id with a newer clock and a different name: ignored.
    alice.setLocalState({ name: 'Mallory' });
    b.send({
      type: MessageType.Awareness,
      update: encodeAwarenessUpdate(alice, [alice.clientID]),
    });
    // B leaving must not remove Ada either.
    b.handle.closed();
    const c = peer(host);
    c.hello();
    await waitFor(() => c.of(MessageType.Awareness).length === 1);
    const replica = new Awareness(new Y.Doc());
    const awarenessMessage = c.of(MessageType.Awareness)[0]!;
    if (awarenessMessage.type !== MessageType.Awareness) throw new Error('expected Awareness');
    applyAwarenessUpdate(replica, awarenessMessage.update, null);
    expect(replica.getStates().get(alice.clientID)).toEqual({ name: 'Ada' });
    alice.destroy();
    replica.destroy();
  });

  it('disconnects a peer that queues more bytes than allowed', async () => {
    const gate = deferred<number>();
    const host = makeHost({
      maxQueuedBytes: 10_000,
      log: { ...bind(new MemoryUpdateLog()), appendUpdate: () => gate.promise },
    });
    const a = peer(host);
    a.hello();
    await waitFor(() => a.of(MessageType.Diff).length === 1);
    const doc = new Y.Doc();
    for (let i = 0; i < 10 && a.closeCode === undefined; i++) {
      a.send({ type: MessageType.Update, ref: i + 1, update: textUpdate('x'.repeat(2_000), doc) });
    }
    expect(a.closeCode).toBe(4000 + ErrorCode.Overloaded);
    gate.resolve(1);
  });

  it('rejects relay-only message types from clients before queueing them', async () => {
    const host = makeHost();
    const a = peer(host);
    a.send({
      type: MessageType.Diff,
      update: new Uint8Array(1_000),
      stateVector: Uint8Array.of(0),
    });
    expect(a.closeCode).toBe(4000 + ErrorCode.BadMessage);
  });

  it('stores an update with missing dependencies once and bounds such updates', async () => {
    const log = new MemoryUpdateLog();
    const host = makeHost({ log, maxPendingBytes: 300 });
    const a = peer(host);
    a.hello();
    await waitFor(() => a.of(MessageType.Diff).length === 1);
    // An update that depends on content the relay has never seen.
    const source = new Y.Doc();
    const text = source.getText('t');
    text.insert(0, 'base');
    const base = Y.encodeStateVector(source);
    text.insert(4, ' more');
    const dependent = Y.encodeStateAsUpdate(source, base);
    a.send({ type: MessageType.Update, ref: 1, update: dependent });
    a.send({ type: MessageType.Update, ref: 2, update: dependent });
    await waitFor(() => a.of(MessageType.Ack).length === 2);
    expect(log.size(DOC)).toBe(1);

    text.insert(0, 'x'.repeat(400));
    a.send({ type: MessageType.Update, ref: 3, update: Y.encodeStateAsUpdate(source, base) });
    await waitFor(() => a.closeCode === 4000 + ErrorCode.TooLarge);
    expect(log.size(DOC)).toBe(1);
  });

  it('ignores awareness updates that name one client id twice', async () => {
    const host = makeHost();
    const a = peer(host);
    const b = peer(host);
    a.hello();
    b.hello();
    await waitFor(() => b.of(MessageType.Diff).length === 1);
    const states = new Awareness(new Y.Doc());
    states.setLocalState({ name: 'Ada' });
    const once = encodeAwarenessUpdate(states, [states.clientID]);
    // Same entry twice in one message: [count=2, entry, entry].
    const entry = once.subarray(1);
    a.send({ type: MessageType.Awareness, update: Uint8Array.of(2, ...entry, ...entry) });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(b.of(MessageType.Awareness)).toEqual([]);
    states.destroy();
  });

  it('loads rooms whose log holds updates with missing dependencies', async () => {
    // The log lacks a writer's first update, so later ones stay pending in the room. Yjs keeps
    // pending structs and deletions in its V2 encoding; the staging copy must decode them so.
    for (let seed = 1; seed <= 20; seed++) {
      const random = prng(seed);
      const int = (n: number) => Math.floor(random() * n);
      const writer = new Y.Doc();
      const updates: Uint8Array[] = [];
      writer.on('update', (update: Uint8Array) => updates.push(update));
      const text = writer.getText('t');
      const fragment = writer.getXmlFragment('x');
      for (let i = 0; i < 6; i++) {
        const roll = random();
        if (roll < 0.3 || text.length === 0) text.insert(int(text.length + 1), 'xy');
        else if (roll < 0.45) text.delete(int(text.length), 1);
        else if (roll < 0.7 || fragment.length === 0) {
          const paragraph = new Y.XmlElement('paragraph');
          paragraph.insert(0, [new Y.XmlText('ab')]);
          fragment.insert(fragment.length, [paragraph]);
        } else if (roll < 0.9) {
          const inner = (fragment.get(int(fragment.length)) as Y.XmlElement).get(0) as Y.XmlText;
          inner.insert(int(inner.length + 1), 'q', random() < 0.5 ? { bold: true } : {});
        } else fragment.delete(int(fragment.length), 1);
      }
      const [first, ...rest] = updates;
      const docId = `pending-${seed}`;
      const log = new MemoryUpdateLog();
      for (const update of rest) await log.appendUpdate(docId, update);
      const host = makeHost({ log });

      const a = peer(host, docId);
      a.hello();
      await waitFor(() => a.of(MessageType.Diff).length === 1 || a.closeCode !== undefined);
      expect(a.closeCode, `seed ${seed}`).toBeUndefined();
      // Resending the pending updates changes nothing: they are already part of the room.
      rest.forEach((update, i) => a.send({ type: MessageType.Update, ref: 1 + i, update }));
      a.send({ type: MessageType.Update, ref: 99, update: first! });
      await waitFor(() => a.of(MessageType.Ack).length === 1 + rest.length);
      expect(log.size(docId), `seed ${seed}`).toBe(1 + rest.length);

      const late = peer(host, docId);
      late.hello();
      await waitFor(() => late.of(MessageType.Diff).length === 1);
      const doc = new Y.Doc();
      Y.applyUpdate(doc, (late.of(MessageType.Diff)[0] as { update: Uint8Array }).update);
      expect(doc.getText('t').toString(), `seed ${seed}`).toBe(text.toString());
      expect(doc.getXmlFragment('x').toString(), `seed ${seed}`).toBe(fragment.toString());
    }
  });

  it('reports handshakes, commits, duplicates, compaction and rejections to the observer', async () => {
    const events: Array<[string, Record<string, unknown>]> = [];
    const spans: string[] = [];
    const record = (name: string) => (event: object) =>
      events.push([name, event as Record<string, unknown>]);
    const host = makeHost({
      compactAfterUpdates: 1,
      observer: {
        handshake: record('handshake'),
        updateCommitted: record('commit'),
        updateDuplicate: record('duplicate'),
        append: record('append'),
        roomLoaded: record('load'),
        compaction: record('compaction'),
        rejected: (reason) => events.push(['rejected', { reason }]),
        span: (name, _attributes, work) => {
          spans.push(name);
          return work();
        },
      },
    });
    const a = peer(host);
    const b = peer(host);
    a.hello();
    b.hello();
    await waitFor(() => b.of(MessageType.Diff).length === 1);
    const update = textUpdate('hello');
    a.send({ type: MessageType.Update, ref: 1, update });
    a.send({ type: MessageType.Update, ref: 2, update });
    await waitFor(() => a.of(MessageType.Ack).length === 2);
    b.send({ type: MessageType.Ack, ref: 1 });
    a.handle.closed();
    await waitFor(() => host.roomCount === 0);
    await waitFor(() => events.some(([name]) => name === 'compaction'));

    const of = (name: string) => events.filter(([n]) => n === name).map(([, event]) => event);
    expect(of('load')).toEqual([expect.objectContaining({ docId: DOC, bytes: 0, updates: 0 })]);
    expect(of('handshake')).toHaveLength(2);
    expect(of('handshake')[0]).toMatchObject({ docId: DOC, rejoin: false });
    expect(of('commit')).toEqual([{ docId: DOC, bytes: update.length, recipients: 1 }]);
    expect(of('duplicate')).toEqual([{ docId: DOC, bytes: update.length }]);
    expect(of('append')).toEqual([expect.objectContaining({ docId: DOC, ok: true })]);
    expect(of('rejected')).toEqual([{ reason: 'bad_message' }]);
    const [compaction] = of('compaction');
    expect(compaction).toMatchObject({ ok: true, pruned: 1, bytesBefore: update.length });
    expect(compaction!.bytesAfter).toBeGreaterThan(0);
    expect(spans).toEqual(
      expect.arrayContaining([
        'room.load',
        'sync.handshake',
        'sync.update',
        'storage.append',
        'room.compact',
      ]),
    );
  });

  it('counts only recipients whose socket took the update', async () => {
    const commits: number[] = [];
    const host = makeHost({
      observer: { updateCommitted: ({ recipients }) => commits.push(recipients) },
    });
    const a = peer(host);
    const b = peer(host);
    const slow = peer(host, DOC, { refuseUpdates: true });
    for (const p of [a, b, slow]) p.hello();
    await waitFor(() => slow.of(MessageType.Diff).length === 1);
    a.send({ type: MessageType.Update, ref: 1, update: textUpdate('hello') });
    await waitFor(() => a.of(MessageType.Ack).length === 1);
    expect(b.of(MessageType.Update)).toHaveLength(1);
    expect(commits).toEqual([1]);
  });

  it('traces only compactions that run, and marks failed ones', async () => {
    const spans: Array<{ name: string; failed: boolean }> = [];
    const compactions: boolean[] = [];
    const log = new MemoryUpdateLog();
    let failSnapshot = false;
    const host = makeHost({
      log: {
        ...bind(log),
        putSnapshot: (docId, uptoSeq, bytes) =>
          failSnapshot
            ? Promise.reject(new Error('disk full'))
            : log.putSnapshot(docId, uptoSeq, bytes),
      },
      compactAfterUpdates: 2,
      observer: {
        compaction: ({ ok }) => compactions.push(ok),
        span: async (name, _attributes, work) => {
          try {
            const result = await work();
            spans.push({ name, failed: false });
            return result;
          } catch (error) {
            spans.push({ name, failed: true });
            throw error;
          }
        },
      },
    });
    const visit = async (updates: number) => {
      const a = peer(host);
      a.hello();
      await waitFor(() => a.of(MessageType.Diff).length === 1);
      for (let i = 0; i < updates; i++) {
        a.send({ type: MessageType.Update, ref: i + 1, update: textUpdate(`x${i}`) });
      }
      await waitFor(() => a.of(MessageType.Ack).length === updates);
      a.handle.closed();
      await waitFor(() => host.roomCount === 0);
    };
    const compacts = () => spans.filter((span) => span.name === 'room.compact');

    // One update is below the threshold: the eviction skips compaction and traces nothing.
    await visit(1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(compacts()).toEqual([]);
    expect(compactions).toEqual([]);

    failSnapshot = true;
    await visit(1);
    await waitFor(() => compactions.length === 1);
    expect(compactions).toEqual([false]);
    expect(compacts()).toEqual([{ name: 'room.compact', failed: true }]);
  });
});

/** Copies an update log's methods so single ones can be overridden in a spread. */
function bind(log: MemoryUpdateLog): UpdateLog {
  return {
    appendUpdate: log.appendUpdate.bind(log),
    readUpdates: log.readUpdates.bind(log),
    latestSnapshot: log.latestSnapshot.bind(log),
    putSnapshot: log.putSnapshot.bind(log),
    pruneUpdates: log.pruneUpdates.bind(log),
  };
}
