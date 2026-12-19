import {
  DocumentCipher,
  ErrorCode,
  generateSecret,
  SyncProvider,
  webSocketTransport,
  type SyncError,
  type TokenSource,
} from '@mergeline/sync';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { issueRoomToken } from './auth.js';
import { createRelayServer, type RelayServer, type RoomTuning } from './server.js';
import { PostgresStorage, SqliteStorage, type Storage } from './storage/index.js';

/**
 * End-to-end: the real provider talks to the real relay over real WebSockets, against SQLite and
 * (with TEST_DATABASE_URL) Postgres.
 */

const postgresUrl = process.env.TEST_DATABASE_URL;
const SECRET = 'integration-secret-'.padEnd(48, 'x');

const backends: Array<[name: string, create: () => Storage, enabled: boolean]> = [
  ['sqlite', () => new SqliteStorage(':memory:'), true],
  ['postgres', () => new PostgresStorage(postgresUrl ?? ''), Boolean(postgresUrl)],
];

describe.each(backends)('sync over WebSocket (%s)', (_name, createStorage, enabled) => {
  let storage: Storage;
  let server: RelayServer;
  let port: number;
  const providers: SyncProvider[] = [];
  // Unique per run so repeated runs against a shared Postgres do not collide.
  let docId: string;
  let counter = 0;

  async function startRelay(rooms: RoomTuning = {}, listenPort = 0) {
    server = createRelayServer({
      storage,
      tokenSecret: SECRET,
      allowedOrigins: ['http://app.test'],
      demoTokens: true,
      rooms: { idleRoomMs: 50, ...rooms },
    });
    port = await server.listen(listenPort, '127.0.0.1');
  }

  beforeEach(async (ctx) => {
    if (!enabled) ctx.skip();
    docId = `it-${process.pid}-${Date.now()}-${++counter}`;
    storage = createStorage();
    await storage.migrate();
    await startRelay();
  });

  afterEach(async () => {
    if (!enabled) return;
    await Promise.all(providers.splice(0).map((provider) => provider.destroyAsync()));
    await server.close();
    await storage.close();
  });

  function client(
    token: TokenSource = () => issueRoomToken(SECRET, docId, 60).token,
    encryption?: DocumentCipher,
  ) {
    const doc = new Y.Doc();
    const errors: SyncError[] = [];
    const provider = new SyncProvider(
      doc,
      docId,
      webSocketTransport(`ws://127.0.0.1:${port}/rooms/${docId}`),
      { token, backoff: { baseMs: 20, maxMs: 200 }, ...(encryption ? { encryption } : {}) },
    );
    provider.on('error', (error) => errors.push(error));
    providers.push(provider);
    return { doc, text: doc.getText('t'), provider, errors };
  }

  it('converges two clients after concurrent edits', async () => {
    const a = client();
    const b = client();
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);
    a.text.insert(0, 'alpha ');
    b.text.insert(0, 'beta ');
    await until(() => a.text.toString() === b.text.toString() && a.text.length === 11);
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);
    expect(await storage.lastSeq(docId)).toBeGreaterThanOrEqual(2);
  });

  it('stores only ciphertext for an encrypted document, through eviction and a late join', async () => {
    const MARKER = 'relay-must-not-see-this';
    const secret = generateSecret();
    const token = () => issueRoomToken(SECRET, docId, 60).token;
    const a = client(token, await DocumentCipher.create(docId, secret));
    const b = client(token, await DocumentCipher.create(docId, secret));
    a.provider.awareness.setLocalStateField('user', { name: 'Ada Lovelace', color: '#3b82f6' });
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);
    a.text.insert(0, `${MARKER} `);
    b.text.insert(0, 'second ');
    await until(() => a.text.toString() === b.text.toString() && a.text.length > 20);
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);
    await Promise.all([a.provider.destroyAsync(), b.provider.destroyAsync()]);

    const stored = [
      ...(await storage.readUpdates(docId, 0)).updates.map((update) => update.bytes),
      ...[await storage.latestSnapshot(docId)].flatMap((snapshot) => snapshot?.bytes ?? []),
    ];
    expect(stored.length).toBeGreaterThan(0);
    for (const bytes of stored) {
      expect(Buffer.from(bytes).includes(MARKER)).toBe(false);
      expect(Buffer.from(bytes).includes('second')).toBe(false);
    }
    expect((await storage.roomKey(docId))?.epoch).toBe(0);

    // After the room was evicted, a late joiner with the key reads it from storage; one
    // without it is refused.
    await new Promise((resolve) => setTimeout(resolve, 120));
    const late = client(token, await DocumentCipher.create(docId, secret));
    await until(() => late.text.toString() === a.text.toString());
    const keyless = client(token);
    await until(() => keyless.provider.locked === 'key-required');
    expect(keyless.text.toString()).toBe('');
  });

  it('merges edits one client made offline once it reconnects', async () => {
    const a = client();
    const b = client();
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);
    a.text.insert(0, 'The cat');
    await until(() => b.text.toString() === 'The cat');

    a.provider.disconnect();
    await until(() => a.provider.status === 'offline');
    a.text.insert(4, 'fast ');
    b.text.insert(4, 'very ');
    await b.provider.whenSynced();

    a.provider.connect();
    await until(() => a.text.toString() === b.text.toString() && a.provider.synced);
    expect(a.text.toString()).toMatch(/^The (fast very |very fast )cat$/);
    expect(a.provider.pendingUpdates).toBe(0);
  });

  it('catches up a late joiner from storage after the room was evicted and compacted', async () => {
    await server.close();
    await startRelay({ compactAfterUpdates: 2 });
    const a = client();
    await a.provider.whenSynced();
    for (const word of ['one ', 'two ', 'three ']) {
      a.text.insert(a.text.length, word);
      await a.provider.whenSynced();
    }
    await a.provider.destroyAsync();
    // Compaction stores the snapshot, then prunes the covered log: wait for both.
    await until(
      async () =>
        (await storage.latestSnapshot(docId)) !== undefined &&
        (await storage.readUpdates(docId, 0)).updates.length === 0,
    );

    const late = client();
    await late.provider.whenSynced();
    expect(late.text.toString()).toBe('one two three ');
  });

  it('reconnects with backoff after a relay restart and delivers queued edits', async () => {
    const a = client();
    const b = client();
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);
    const statuses: string[] = [];
    a.provider.on('status', (status) => statuses.push(status));

    const oldPort = port;
    await server.close();
    await until(() => a.provider.status !== 'synced' && b.provider.status !== 'synced');
    a.text.insert(0, 'while the relay was down');
    // Let a few reconnect attempts fail.
    await new Promise((resolve) => setTimeout(resolve, 150));
    await startRelay({}, oldPort);

    await until(() => b.text.toString() === 'while the relay was down', 10_000);
    expect(statuses.filter((status) => status === 'connecting').length).toBeGreaterThan(1);
    await a.provider.whenSynced();
    expect(a.provider.pendingUpdates).toBe(0);
  });

  it('refuses clients without a valid token', async () => {
    const intruder = client('forged.token');
    await until(() => intruder.errors.some((error) => error.code === ErrorCode.Unauthorized));
    const foreign = client(issueRoomToken(SECRET, 'some-other-doc', 60).token);
    await until(() => foreign.errors.some((error) => error.code === ErrorCode.Unauthorized));
    expect(intruder.provider.synced).toBe(false);
    expect(await storage.lastSeq(docId)).toBe(0);
  });

  it('ends a session when its token expires and resumes with a fresh one', async () => {
    let issued = 0;
    const a = client(() => {
      issued++;
      return issueRoomToken(SECRET, docId, 1).token;
    });
    await a.provider.whenSynced();
    await until(() => a.errors.some((error) => error.code === ErrorCode.Unauthorized), 3_000);
    await until(() => issued >= 2 && a.provider.synced, 3_000);
  });

  it('uses tokens from the HTTP endpoint', async () => {
    const fetchToken = async () => {
      const res = await fetch(`http://127.0.0.1:${port}/token`, {
        method: 'POST',
        headers: { origin: 'http://app.test' },
        body: JSON.stringify({ docId }),
      });
      return ((await res.json()) as { token: string }).token;
    };
    const a = client(fetchToken);
    await a.provider.whenSynced();
  });

  it('syncs deltas larger than the 1 MiB frame limit', async () => {
    const a = client();
    await a.provider.whenSynced();
    a.provider.disconnect();
    const big = 'lorem ipsum '.repeat(200_000);
    a.text.insert(0, big);
    a.provider.connect();
    await a.provider.whenSynced();

    const b = client();
    await b.provider.whenSynced();
    expect(b.text.length).toBe(big.length);
  });

  it('shares awareness and drops a peer that disconnects', async () => {
    const a = client();
    const b = client();
    a.provider.awareness.setLocalStateField('user', { name: 'Ada' });
    await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);
    await until(() => b.provider.awareness.getStates().has(a.doc.clientID));
    a.provider.disconnect();
    await until(() => !b.provider.awareness.getStates().has(a.doc.clientID));
  });
});

async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
