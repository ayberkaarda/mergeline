import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { DocumentCipher, generateSecret, SealedKind, sha256 } from './e2e.js';
import { SimulatedLink, type LinkConditions } from './memory-transport.js';
import {
  AckStatus,
  decodeMessage,
  encodeMessage,
  ErrorCode,
  MessageType,
  type Message,
  type SealedAckMessage,
  type SealedDiffMessage,
} from './protocol.js';
import {
  RotationOutcomeUnknownError,
  RotationRefusedError,
  SyncProvider,
  type LockReason,
  type SyncProviderOptions,
} from './provider.js';
import { MemoryUpdateLog, RoomHost, type PeerSocket, type RoomHostOptions } from './server.js';
import { waitFor } from './test-utils.js';

const DOC = 'sealed-doc';
const FAST_BACKOFF = { baseMs: 5, maxMs: 40 };
const MARKER = 'plaintext-marker-7f3a';
const NAME = 'Ada Lovelace';

/** Lets tests compact after a handful of updates. */
const LENIENT = { minSnapshotUpdates: 1, minSnapshotIntervalMs: 0 } as const;

const contains = (bytes: Uint8Array, needle: string) => Buffer.from(bytes).includes(needle);

describe('end-to-end encrypted rooms', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  function setup(hostOptions: Partial<RoomHostOptions> = {}) {
    const log = new MemoryUpdateLog();
    const options = { log, idleRoomMs: 20, ...LENIENT, ...hostOptions };
    let host = new RoomHost(options);
    cleanups.push(() => host.close());
    /** Every frame the relay received or sent. */
    const frames: Uint8Array[] = [];

    function client(
      options: SyncProviderOptions & {
        conditions?: Partial<LinkConditions>;
        /** Return false to lose a relay message and close the connection instead. */
        deliver?: (message: Message) => boolean;
      } = {},
      doc = new Y.Doc(),
    ) {
      const { conditions, deliver, ...providerOptions } = options;
      const down: { socket: PeerSocket | undefined; frames: Uint8Array[] } = {
        socket: undefined,
        frames: [],
      };
      const link = new SimulatedLink({
        accept: (socket) => {
          down.socket = socket;
          const recording: PeerSocket = {
            send: (frame) => {
              if (deliver && !deliver(decodeMessage(frame))) {
                socket.close(1006, 'lost');
                return false;
              }
              frames.push(frame.slice());
              down.frames.push(frame.slice());
              return socket.send(frame);
            },
            close: (code, reason) => socket.close(code, reason),
          };
          const handle = host.accept(DOC, recording, `peer-${doc.clientID}`);
          return {
            receive: (frame) => {
              frames.push(frame.slice());
              handle.receive(frame);
            },
            closed: () => handle.closed(),
          };
        },
        ...conditions,
      });
      const provider = new SyncProvider(doc, DOC, link.transport, {
        backoff: FAST_BACKOFF,
        ackTimeoutMs: 2_000,
        ...providerOptions,
      });
      const locks: LockReason[] = [];
      provider.on('locked', (reason) => locks.push(reason));
      const errors: string[] = [];
      provider.on('error', (error) => errors.push(error.message));
      cleanups.push(() => provider.destroyAsync());
      return { doc, text: doc.getText('t'), provider, link, locks, errors, down };
    }
    const restart = async () => {
      await host.close();
      host = new RoomHost(options);
    };
    return { log, client, frames, restart, host: () => host };
  }

  const cipherFor = (secret = generateSecret()) => DocumentCipher.create(DOC, secret);

  it('converges two clients while the relay only ever sees ciphertext', async () => {
    const { client, log, frames, host } = setup();
    const secret = generateSecret();
    const a = client({ encryption: await cipherFor(secret) });
    const b = client({ encryption: await cipherFor(secret) });
    a.provider.awareness.setLocalStateField('user', { name: NAME, color: '#3b82f6' });
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);
    a.text.insert(0, `${MARKER} from a. `);
    b.text.insert(0, 'b was here. ');
    await waitFor(() => a.text.toString() === b.text.toString() && a.text.length > 30);
    await waitFor(() => [...b.provider.awareness.getStates().values()].some((s) => s.user));
    const seen = [...b.provider.awareness.getStates().values()].find((s) => s.user);
    expect(seen?.user).toEqual({ name: NAME, color: '#3b82f6' });
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);

    expect(log.size(DOC)).toBeGreaterThan(0);
    for (const bytes of log.storedBytes(DOC)) {
      expect(contains(bytes, MARKER)).toBe(false);
      expect(contains(bytes, 'was here')).toBe(false);
    }
    expect(frames.length).toBeGreaterThan(4);
    for (const frame of frames) {
      expect(contains(frame, MARKER)).toBe(false);
      expect(contains(frame, 'Ada')).toBe(false);
    }
    // The relay's own copy of the room presence is sealed too.
    expect(host().roomCount).toBe(1);
  });

  it('serves a late joiner from a client-made snapshot and prunes the log', async () => {
    const { client, log } = setup();
    const secret = generateSecret();
    const a = client({ encryption: await cipherFor(secret), compactAfterUpdates: 5 });
    await a.provider.whenSynced();
    for (let i = 0; i < 12; i++) {
      a.text.insert(a.text.length, `${i} `);
      await a.provider.whenSynced();
    }
    const snapshot = await waitForSnapshot(log);
    expect(snapshot.uptoSeq).toBeGreaterThanOrEqual(5);
    expect(log.size(DOC)).toBeLessThan(12);
    // The snapshot opens with the key and holds the document as of its sequence number.
    const cipher = await cipherFor(secret);
    const restored = new Y.Doc();
    Y.applyUpdate(restored, await cipher.openSnapshot(0, snapshot.uptoSeq, snapshot.bytes));
    expect(restored.getText('t').toString()).toContain('0 1 2 3 4');

    const late = client({ encryption: await cipherFor(secret) });
    await late.provider.whenSynced();
    await waitFor(() => late.text.toString() === a.text.toString());
  });

  it('compacts after rotation and keeps pruning after an incremental reconnect', async () => {
    const { client, log, frames } = setup();
    const a = client({ encryption: await cipherFor(), compactAfterUpdates: 2 });
    await a.provider.whenSynced();
    const append = async (count: number) => {
      for (let i = 0; i < count; i++) {
        a.text.insert(a.text.length, 'x');
        await a.provider.whenSynced();
      }
    };

    await append(1);
    await a.provider.rotateKey(await cipherFor());
    await a.provider.whenSynced();
    await append(2);
    await waitForAsync(async () => (await log.latestSnapshot(DOC))?.uptoSeq === 3);
    await append(2);
    await waitForAsync(async () => (await log.roomKey(DOC))?.baseSeq === 3);

    a.link.setOnline(false);
    await waitFor(() => a.provider.status === 'offline');
    a.link.setOnline(true);
    await a.provider.whenSynced();
    await append(2);
    await waitForAsync(async () => (await log.roomKey(DOC))?.baseSeq === 5);
    expect((await log.readUpdates(DOC, 0)).updates.map(({ seq }) => seq)).toEqual([6, 7]);
    expect(
      frames
        .map(decodeMessage)
        .filter((message) => message.type === MessageType.SealedSnapshot)
        .map(({ baseSeq }) => baseSeq),
    ).toEqual([1, 3, 5]);
  });

  it('backs off after a stale snapshot even when the next diff still calls for compaction', async () => {
    const { client, log, frames } = setup();
    vi.spyOn(log, 'putSealedSnapshot').mockResolvedValue(false);
    const a = client({ encryption: await cipherFor(), compactAfterUpdates: 1 });
    await a.provider.whenSynced();
    a.text.insert(0, 'edit');
    const sent = () => frames.map(decodeMessage);
    await waitFor(() => sent().filter(({ type }) => type === MessageType.SealedDiff).length >= 2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent().filter(({ type }) => type === MessageType.SealedSnapshot)).toHaveLength(1);
  });

  it('keeps its place across reconnects and relay restarts', async () => {
    const { client, restart } = setup();
    const secret = generateSecret();
    const a = client({ encryption: await cipherFor(secret) });
    const b = client({ encryption: await cipherFor(secret) });
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);
    a.text.insert(0, 'one ');
    await waitFor(() => b.text.toString() === 'one ');
    b.link.setOnline(false);
    a.text.insert(4, 'two ');
    b.text.insert(0, 'zero ');
    await a.provider.whenSynced();
    b.link.setOnline(true);
    await waitFor(() => a.text.toString() === b.text.toString() && a.text.length === 13);

    a.link.setOnline(false);
    b.link.setOnline(false);
    await restart();
    a.text.insert(0, 'A ');
    a.link.setOnline(true);
    b.link.setOnline(true);
    await waitFor(
      () => b.text.toString().startsWith('A ') && a.text.toString() === b.text.toString(),
    );
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);
  });

  it('locks a client without the key or with the wrong one, and shows it nothing', async () => {
    const { client, frames } = setup();
    const owner = client({ encryption: await cipherFor() });
    await owner.provider.whenSynced();
    owner.text.insert(0, MARKER);
    await owner.provider.whenSynced();

    const keyless = client();
    await waitFor(() => keyless.locks.length > 0);
    expect(keyless.locks).toEqual(['key-required']);
    expect(keyless.provider.locked).toBe('key-required');

    const wrong = client({ encryption: await cipherFor() });
    await waitFor(() => wrong.locks.length > 0);
    expect(wrong.locks).toEqual(['key-rejected']);
    expect(wrong.text.toString()).toBe('');
    expect(keyless.text.toString()).toBe('');
    // A locked provider does not keep knocking.
    const count = frames.length;
    wrong.provider.connect();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(frames.length).toBe(count);
    expect(wrong.provider.status).toBe('offline');
  });

  it('refuses to encrypt a document that already holds plain data', async () => {
    const { client } = setup();
    const plain = client();
    await plain.provider.whenSynced();
    plain.text.insert(0, 'plain');
    await plain.provider.whenSynced();
    const sealed = client({ encryption: await cipherFor() });
    await waitFor(() => sealed.locks.length > 0);
    expect(sealed.locks).toEqual(['plain-room']);
    expect(plain.provider.locked).toBeUndefined();
  });

  it('rotates the key: old links stop working, new ones see everything', async () => {
    const { client, log } = setup();
    const oldSecret = generateSecret();
    const a = client({ encryption: await cipherFor(oldSecret) });
    const b = client({ encryption: await cipherFor(oldSecret) });
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);
    a.text.insert(0, 'before rotation. ');
    await waitFor(() => b.text.length > 0);
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);

    const newSecret = generateSecret();
    const next = await cipherFor(newSecret);
    await a.provider.rotateKey(next);
    expect(a.provider.cipher).toBe(next);
    await waitFor(() => b.locks.length > 0);
    expect(b.locks).toEqual(['key-rejected']);
    await a.provider.whenSynced();
    expect(a.provider.keyEpoch).toBe(1);

    a.text.insert(a.text.length, 'after rotation.');
    await a.provider.whenSynced();
    // Everything stored is sealed under the new key: the old one opens nothing.
    const oldCipher = await cipherFor(oldSecret);
    const snapshot = (await log.latestSnapshot(DOC))!;
    await expect(oldCipher.openSnapshot(1, snapshot.uptoSeq, snapshot.bytes)).rejects.toThrow();
    for (const { bytes } of (await log.readUpdates(DOC, 0)).updates) {
      await expect(oldCipher.openUpdate(1, bytes)).rejects.toThrow();
      expect((await next.openUpdate(1, bytes)).update.length).toBeGreaterThan(0);
    }

    const stale = client({ encryption: await cipherFor(oldSecret) });
    await waitFor(() => stale.locks.length > 0);
    expect(stale.locks).toEqual(['key-rejected']);

    const fresh = client({ encryption: await cipherFor(newSecret) });
    await fresh.provider.whenSynced();
    await waitFor(() => fresh.text.toString() === 'before rotation. after rotation.');
  });

  it('carries edits that waited for the new key through a rotation', async () => {
    const { client } = setup();
    const a = client({ encryption: await cipherFor() });
    await a.provider.whenSynced();
    a.text.insert(0, 'x');
    await a.provider.whenSynced();
    const secret = generateSecret();
    const rotating = a.provider.rotateKey(await cipherFor(secret));
    a.text.insert(1, 'y');
    await rotating;
    await a.provider.whenSynced();
    const fresh = client({ encryption: await cipherFor(secret) });
    await waitFor(() => fresh.text.toString() === 'xy');
  });

  it('drops an update the relay replays', async () => {
    const { client } = setup();
    const secret = generateSecret();
    const a = client({ encryption: await cipherFor(secret) });
    const b = client({ encryption: await cipherFor(secret) });
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);
    const captured = () =>
      b.down.frames.map(decodeMessage).filter((message) => message.type === MessageType.Update);
    a.text.insert(0, 'once');
    await waitFor(() => captured().length === 1 && b.text.toString() === 'once');
    let applied = 0;
    b.doc.on('update', () => applied++);
    expect(b.provider.replaysDropped).toBe(0);
    // The same ciphertext again under a new sequence number, as a misbehaving relay could send.
    b.down.socket!.send(encodeMessage({ ...captured()[0]!, ref: 999 } as Message));
    // The provider itself refuses it, before Yjs could deduplicate it.
    await waitFor(() => b.provider.replaysDropped === 1);
    expect(applied).toBe(0);
    expect(b.text.toString()).toBe('once');
  });

  it('applies distinct sealed updates when decoded metadata repeats', async () => {
    const { client } = setup();
    const secret = generateSecret();
    const receivingCipher = await cipherFor(secret);
    const openUpdate = receivingCipher.openUpdate.bind(receivingCipher);
    vi.spyOn(receivingCipher, 'openUpdate').mockImplementation(async (epoch, envelope) => ({
      ...(await openUpdate(epoch, envelope)),
      sender: 'test-session',
      counter: 1,
    }));

    const writer = client({ encryption: await cipherFor(secret) });
    const live = client({ encryption: receivingCipher });
    await Promise.all([writer.provider.whenSynced(), live.provider.whenSynced()]);
    for (const word of ['first', ' second']) {
      writer.text.insert(writer.text.length, word);
      await writer.provider.whenSynced();
    }
    const late = client({ encryption: receivingCipher });
    await late.provider.whenSynced();
    await waitFor(() => live.text.toString() === 'first second');
    expect(late.text.toString()).toBe('first second');
    expect(live.provider.replaysDropped + late.provider.replaysDropped).toBe(0);
  });

  it('confirms the rotation of a room that holds nothing yet', async () => {
    const { client } = setup();
    const a = client({ encryption: await cipherFor() });
    await a.provider.whenSynced();
    const next = await cipherFor();
    await a.provider.rotateKey(next);
    expect(a.provider.cipher).toBe(next);
    await a.provider.whenSynced();
    expect(a.provider.keyEpoch).toBe(1);
  });

  it.each(['destroy', 'disconnect', 'lock', 'timeout'] as const)(
    'ends a rotation waiting for sync on %s',
    async (ending) => {
      const { client, frames } = setup();
      const cipher = await cipherFor();
      const next = await cipherFor();
      if (ending === 'lock') {
        const other = client({ encryption: next });
        await other.provider.whenSynced();
      }
      const a = client(
        ending === 'lock'
          ? { encryption: cipher }
          : {
              encryption: cipher,
              token: () => new Promise<string>(() => undefined),
              ackTimeoutMs: ending === 'timeout' ? 30 : 2_000,
            },
      );
      const rotating = a.provider.rotateKey(next);
      const result = expect(rotating).rejects;
      const rejected =
        ending === 'timeout'
          ? result.toThrow('the key rotation timed out')
          : result.toBeInstanceOf(RotationRefusedError);
      if (ending === 'destroy') await a.provider.destroyAsync();
      else if (ending === 'disconnect') a.provider.disconnect();
      else if (ending === 'lock') await waitFor(() => a.provider.locked === 'key-rejected');
      await rejected;
      expect(frames.map(decodeMessage).some(({ type }) => type === MessageType.Rotate)).toBe(false);
    },
  );

  it('reports an unknown outcome when the answer to a committed rotation is lost', async () => {
    const { client, log } = setup();
    const secret = generateSecret();
    let loseAck = false;
    const a = client({
      encryption: await cipherFor(secret),
      deliver: (message) => !(loseAck && message.type === MessageType.SealedAck),
    });
    await a.provider.whenSynced();
    a.text.insert(0, 'keep me');
    await a.provider.whenSynced();
    loseAck = true;
    const newSecret = generateSecret();
    const rotating = a.provider.rotateKey(await cipherFor(newSecret));
    await expect(rotating).rejects.toBeInstanceOf(RotationOutcomeUnknownError);
    // The relay did switch: the old key is refused on reconnect, the new one opens everything.
    await waitFor(() => a.locks.length > 0);
    expect(a.locks).toEqual(['key-rejected']);
    expect((await log.roomKey(DOC))?.epoch).toBe(1);
    const fresh = client({ encryption: await cipherFor(newSecret) });
    await waitFor(() => fresh.text.toString() === 'keep me');
  });

  it('never counts an update that did not open as applied, and builds nothing on it', async () => {
    const { client, log, frames } = setup();
    const secret = generateSecret();
    const a = client({ encryption: await cipherFor(secret) });
    await a.provider.whenSynced();
    a.text.insert(0, 'first ');
    await a.provider.whenSynced();
    a.text.insert(6, 'second');
    await a.provider.whenSynced();
    await a.provider.destroyAsync();
    await new Promise((resolve) => setTimeout(resolve, 60)); // the room is evicted
    // A stored envelope that no longer opens (one byte of its tag flipped).
    const stored = (await log.readUpdates(DOC, 0)).updates[0]!.bytes.slice();
    stored[stored.length - 1]! ^= 1;
    await log.appendUpdate(DOC, stored);

    const b = client({ encryption: await cipherFor(secret), compactAfterUpdates: 1 });
    await waitFor(() => b.provider.undecryptable === 1);
    await waitFor(() => b.text.toString() === 'first second');
    const hellos = () =>
      frames.map(decodeMessage).filter((message) => message.type === MessageType.SealedHello);
    const count = hellos().length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    // No snapshot drops the hole, no rotation replaces it, and no handshake loop chases it.
    expect(await log.latestSnapshot(DOC)).toBeUndefined();
    await expect(b.provider.rotateKey(await cipherFor())).rejects.toBeInstanceOf(
      RotationRefusedError,
    );
    expect(hellos().length - count).toBeLessThanOrEqual(1);
    expect(b.errors.some((message) => message.includes('could not decrypt'))).toBe(true);
  });

  it('rebuilds from the recovery base and replaces an incomplete snapshot', async () => {
    const { client, log, host } = setup();
    const secret = generateSecret();
    const cipher = await cipherFor(secret);
    const a = client({ encryption: cipher });
    await a.provider.whenSynced();
    for (const word of ['alpha ', 'beta ', 'gamma']) {
      a.text.insert(a.text.length, word);
      await a.provider.whenSynced();
    }
    // A key holder uploads a snapshot that lacks everything it claims to cover.
    const lastSeq = (await log.readUpdates(DOC, 0)).updates.at(-1)!.seq;
    const handle = host().accept(DOC, { send: () => true, close: () => undefined }, 'faulty');
    const say = (message: Message) => handle.receive(encodeMessage(message));
    say({ type: MessageType.SealedHello, docId: DOC, token: '', proof: cipher.proof, afterSeq: 0 });
    say({
      type: MessageType.SealedSnapshot,
      ref: 1,
      uptoSeq: lastSeq,
      baseSeq: 0,
      baseDigest: new Uint8Array(),
      snapshot: await cipher.sealSnapshot(0, lastSeq, Y.encodeStateAsUpdate(new Y.Doc())),
    });
    await waitForAsync(async () => (await log.latestSnapshot(DOC))?.uptoSeq === lastSeq);
    // The log it claims to replace is still there.
    expect(log.size(DOC)).toBe(lastSeq);

    const late = client({ encryption: await cipherFor(secret) });
    await waitFor(() => late.text.toString() === 'alpha beta gamma');
    await waitFor(() => late.errors.some((message) => message.includes('lacks part')));
    // The late joiner replaces the faulty checkpoint with one that holds everything.
    await waitForAsync(async () => {
      const latest = await log.latestSnapshot(DOC);
      if (!latest) return false;
      const restored = new Y.Doc();
      Y.applyUpdate(restored, await cipher.openSnapshot(0, latest.uptoSeq, latest.bytes));
      return restored.getText('t').toString() === 'alpha beta gamma';
    });
    expect((await log.roomKey(DOC))?.baseSeq).toBe(0);
  });

  it('downloads a history larger than one page', async () => {
    const { client, frames } = setup({ sealedPageBytes: 300 });
    const secret = generateSecret();
    const a = client({ encryption: await cipherFor(secret), compactAfterUpdates: 1_000 });
    await a.provider.whenSynced();
    for (let i = 0; i < 20; i++) {
      a.text.insert(a.text.length, `${i} `);
      await a.provider.whenSynced();
    }
    const late = client({ encryption: await cipherFor(secret) });
    await late.provider.whenSynced();
    expect(late.text.toString()).toBe(a.text.toString());
    const diffs = frames
      .map(decodeMessage)
      .filter((message) => message.type === MessageType.SealedDiff && message.entries.length > 1);
    expect(diffs.length).toBeGreaterThan(1);
  });

  it('keeps an update the room quota refused queued, and reports it', async () => {
    const { client, log } = setup({ maxSealedRoomBytes: 400 });
    const a = client({ encryption: await cipherFor() });
    await a.provider.whenSynced();
    a.text.insert(0, 'x'.repeat(600));
    await waitFor(() => a.errors.some((message) => message.includes('storage quota')));
    expect(a.provider.pendingUpdates).toBe(1);
    expect(log.size(DOC)).toBe(0);
    expect(a.provider.status).toBe('syncing');
  });
});

describe('RoomHost with encrypted rooms', () => {
  const hosts: RoomHost[] = [];
  afterEach(async () => {
    await Promise.all(hosts.splice(0).map((host) => host.close()));
  });

  function peer(host: RoomHost) {
    const received: Message[] = [];
    let closeCode: number | undefined;
    const handle = host.accept(
      DOC,
      {
        send: (frame) => void received.push(decodeMessage(frame)),
        close: (code) => (closeCode = code),
      },
      `peer-${Math.random()}`,
    );
    return {
      received,
      send: (message: Message) => handle.receive(encodeMessage(message)),
      sealedHello: (cipher: DocumentCipher, afterSeq = 0) =>
        handle.receive(
          encodeMessage({
            type: MessageType.SealedHello,
            docId: DOC,
            token: '',
            proof: cipher.proof,
            afterSeq,
          }),
        ),
      get closeCode() {
        return closeCode;
      },
      of: (type: number) => received.filter((message) => message.type === type),
    };
  }

  const closedWith = (code: number) => 4000 + code;

  it('refuses malformed frames in an encrypted room', async () => {
    const host = new RoomHost({ log: new MemoryUpdateLog(), idleRoomMs: 10 });
    hosts.push(host);
    const cipher = await DocumentCipher.create(DOC, generateSecret());
    const cases: Array<[string, (p: ReturnType<typeof peer>) => void]> = [
      [
        'a plain update',
        (p) => p.send({ type: MessageType.Update, ref: 1, update: Uint8Array.of(0, 0) }),
      ],
      [
        'a snapshot sent as an update',
        (p) =>
          void cipher
            .sealSnapshot(0, 1, Uint8Array.of(1))
            .then((update) => p.send({ type: MessageType.Update, ref: 1, update })),
      ],
      [
        'a plain presence state',
        (p) => {
          const awareness = new Awareness(new Y.Doc());
          awareness.setLocalState({ user: { name: NAME } });
          p.send({
            type: MessageType.Awareness,
            update: encodeAwarenessUpdate(awareness, [awareness.clientID]),
          });
          awareness.destroy();
        },
      ],
      [
        'a plain Hello afterwards',
        (p) =>
          p.send({ type: MessageType.Hello, docId: DOC, token: '', stateVector: Uint8Array.of(0) }),
      ],
    ];
    for (const [what, act] of cases) {
      const p = peer(host);
      p.sealedHello(cipher);
      await waitFor(() => p.of(MessageType.SealedDiff).length === 1, 2_000, `diff for ${what}`);
      act(p);
      await waitFor(() => p.closeCode !== undefined, 2_000, `close for ${what}`);
      expect(p.closeCode, what).toBe(closedWith(ErrorCode.BadMessage));
    }

    const short = peer(host);
    short.send({
      type: MessageType.SealedHello,
      docId: DOC,
      token: '',
      proof: new Uint8Array(8),
      afterSeq: 0,
    });
    await waitFor(() => short.closeCode !== undefined);
    expect(short.closeCode).toBe(closedWith(ErrorCode.BadMessage));
  });

  it('closes plain members when a room becomes encrypted and refuses them afterwards', async () => {
    const host = new RoomHost({ log: new MemoryUpdateLog(), idleRoomMs: 10 });
    hosts.push(host);
    const plain = peer(host);
    plain.send({ type: MessageType.Hello, docId: DOC, token: '', stateVector: Uint8Array.of(0) });
    await waitFor(() => plain.of(MessageType.Diff).length === 1);
    const sealed = peer(host);
    sealed.sealedHello(await DocumentCipher.create(DOC, generateSecret()));
    await waitFor(() => sealed.of(MessageType.SealedDiff).length === 1);
    await waitFor(() => plain.closeCode !== undefined);
    expect(plain.closeCode).toBe(closedWith(ErrorCode.KeyRequired));

    const late = peer(host);
    late.send({ type: MessageType.Hello, docId: DOC, token: '', stateVector: Uint8Array.of(0) });
    await waitFor(() => late.closeCode !== undefined);
    expect(late.closeCode).toBe(closedWith(ErrorCode.KeyRequired));
  });

  async function sealedRoom(options: Partial<RoomHostOptions> = {}) {
    const log = new MemoryUpdateLog();
    const host = new RoomHost({ log, idleRoomMs: 10, ...LENIENT, ...options });
    hosts.push(host);
    const cipher = await DocumentCipher.create(DOC, generateSecret());
    const p = peer(host);
    p.sealedHello(cipher);
    await waitFor(() => p.of(MessageType.SealedDiff).length === 1);
    const acks = () => p.of(MessageType.SealedAck) as SealedAckMessage[];
    const append = async (count: number) => {
      const before = acks().length;
      for (let i = 0; i < count; i++) {
        const ref = 1000 + before + i;
        const update = await cipher.sealUpdate(0, Uint8Array.of(1), ref, Uint8Array.of(0, 0));
        p.send({ type: MessageType.Update, ref, update });
      }
      await waitFor(() => acks().length === before + count);
    };
    const snapshot = async (
      ref: number,
      uptoSeq: number,
      baseSeq: number,
      bytes = 2,
      digest?: Uint8Array,
    ) => {
      const base = await log.snapshotAt(DOC, baseSeq);
      p.send({
        type: MessageType.SealedSnapshot,
        ref,
        uptoSeq,
        baseSeq,
        baseDigest: digest ?? (base ? await sha256(base.bytes) : new Uint8Array()),
        snapshot: await cipher.sealSnapshot(0, uptoSeq, new Uint8Array(bytes)),
      });
    };
    const answer = async (ref: number) => {
      await waitFor(() => acks().some((ack) => ack.ref === ref));
      const ack = acks().find((candidate) => candidate.ref === ref)!;
      return { seq: ack.seq, status: ack.status };
    };
    return { log, host, cipher, p, acks, append, snapshot, answer };
  }

  it('keeps the recovery base a snapshot names, and rotations only when current', async () => {
    const { log, p, append, snapshot, answer } = await sealedRoom();
    await append(3);
    await snapshot(10, 2, 0);
    expect(await answer(10)).toEqual({ seq: 2, status: AckStatus.Stored });
    // Base 0 (the start of the log) is kept: nothing is pruned yet.
    expect(log.size(DOC)).toBe(3);
    await snapshot(11, 2, 2); // covers nothing past its base
    await snapshot(12, 9, 2); // beyond the log
    await snapshot(13, 3, 1); // names a checkpoint the relay does not keep
    for (const ref of [11, 12, 13]) {
      expect(await answer(ref)).toEqual({ seq: 0, status: AckStatus.Stale });
    }
    await snapshot(14, 3, 2);
    expect(await answer(14)).toEqual({ seq: 3, status: AckStatus.Stored });
    // The checkpoint at 2 is the base now: it and the update after it stay.
    expect(log.size(DOC)).toBe(1);
    expect((await log.snapshotAt(DOC, 2))?.uptoSeq).toBe(2);
    expect((await log.roomKey(DOC))?.baseSeq).toBe(2);

    const next = await DocumentCipher.create(DOC, generateSecret());
    const rotate = async (ref: number, epoch: number, uptoSeq: number) =>
      p.send({
        type: MessageType.Rotate,
        ref,
        epoch,
        verifier: next.verifier,
        uptoSeq,
        snapshot: await next.sealSnapshot(epoch, uptoSeq, Uint8Array.of(0, 0)),
      });
    await rotate(20, 1, 2); // behind the log
    await rotate(21, 2, 3); // skips an epoch
    await rotate(22, 1, 3);
    expect(await answer(20)).toEqual({ seq: 0, status: AckStatus.Stale });
    expect(await answer(21)).toEqual({ seq: 0, status: AckStatus.Stale });
    expect(await answer(22)).toEqual({ seq: 3, status: AckStatus.Stored });
    expect(log.size(DOC)).toBe(0);
    expect(await log.roomKey(DOC)).toMatchObject({ epoch: 1, baseSeq: 3 });
    expect(readKind((await log.latestSnapshot(DOC))!.bytes)).toBe(SealedKind.Snapshot);
  });

  it('requires the digest of the exact checkpoint before promoting it to the recovery base', async () => {
    const { log, append, snapshot, answer } = await sealedRoom();
    await append(3);
    await snapshot(1, 2, 0);
    expect((await answer(1)).status).toBe(AckStatus.Stored);
    const stored = (await log.snapshotAt(DOC, 2))!;
    const otherDigest = await sha256(Uint8Array.of(42));
    await snapshot(2, 3, 2, 2, otherDigest);
    expect((await answer(2)).status).toBe(AckStatus.Stale);
    expect((await log.roomKey(DOC))?.baseSeq).toBe(0);
    expect(log.size(DOC)).toBe(3);

    await snapshot(3, 3, 2, 2, await sha256(stored.bytes));
    expect((await answer(3)).status).toBe(AckStatus.Stored);
    expect((await log.snapshotAt(DOC, 2))?.bytes).toEqual(stored.bytes);
    expect(log.size(DOC)).toBe(1);
  });

  it('confirms the rotation of an empty room explicitly, with sequence number 0', async () => {
    const { log, p, answer } = await sealedRoom();
    const next = await DocumentCipher.create(DOC, generateSecret());
    p.send({
      type: MessageType.Rotate,
      ref: 1,
      epoch: 1,
      verifier: next.verifier,
      uptoSeq: 0,
      snapshot: await next.sealSnapshot(1, 0, Uint8Array.of(0, 0)),
    });
    expect(await answer(1)).toEqual({ seq: 0, status: AckStatus.Stored });
    expect((await log.roomKey(DOC))?.epoch).toBe(1);
  });

  it('throttles client snapshots by update count, interval and byte budget', async () => {
    const few = await sealedRoom({ minSnapshotUpdates: 5 });
    await few.append(3);
    await few.snapshot(1, 3, 0);
    expect(await few.answer(1)).toEqual({ seq: 0, status: AckStatus.Refused });

    const often = await sealedRoom({ minSnapshotIntervalMs: 60_000 });
    await often.append(4);
    await often.snapshot(1, 2, 0);
    expect((await often.answer(1)).status).toBe(AckStatus.Stored);
    await often.snapshot(2, 4, 2);
    expect(await often.answer(2)).toEqual({ seq: 0, status: AckStatus.Refused });

    const large = await sealedRoom({ snapshotBytesPerHour: 1_000 });
    await large.append(2);
    await large.snapshot(1, 2, 0, 2_000);
    expect(await large.answer(1)).toEqual({ seq: 0, status: AckStatus.Refused });
    expect(await large.log.latestSnapshot(DOC)).toBeUndefined();
  });

  it('refuses updates past the room quota without storing them', async () => {
    const { log, p, cipher, acks } = await sealedRoom({ maxSealedRoomBytes: 500 });
    const update = await cipher.sealUpdate(0, Uint8Array.of(1), 1, new Uint8Array(600));
    p.send({ type: MessageType.Update, ref: 7, update });
    await waitFor(() => acks().length === 1);
    expect(acks()[0]).toMatchObject({ ref: 7, seq: 0, status: AckStatus.Refused });
    expect(log.size(DOC)).toBe(0);
    expect(p.closeCode).toBeUndefined();
  });

  it('pages a large history by byte budget', async () => {
    const { host, append, cipher } = await sealedRoom({ sealedPageBytes: 200 });
    await append(12);
    const late = peer(host);
    late.sealedHello(cipher);
    await waitFor(() => late.of(MessageType.SealedDiff).length === 1);
    const first = late.of(MessageType.SealedDiff)[0] as SealedDiffMessage;
    expect(first.more).toBe(true);
    expect(first.entries.length).toBeGreaterThan(0);
    expect(first.entries.length).toBeLessThan(12);
    const bytes = first.entries.reduce((sum, entry) => sum + entry.bytes.length, 0);
    expect(bytes).toBeLessThanOrEqual(200);
  });
});

async function waitForAsync(condition: () => Promise<boolean>, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function readKind(envelope: Uint8Array): number {
  return envelope[1]!;
}

async function waitForSnapshot(log: MemoryUpdateLog) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const snapshot = await log.latestSnapshot(DOC);
    if (snapshot) return snapshot;
    if (Date.now() > deadline) throw new Error('timed out waiting for a client snapshot');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
