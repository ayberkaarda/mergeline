import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PostgresStorage } from './postgres.js';
import { SqliteStorage } from './sqlite.js';
import type { Storage } from './types.js';

const postgresUrl = process.env.TEST_DATABASE_URL;

const factories: Array<[name: string, create: () => Storage, enabled: boolean]> = [
  ['sqlite', () => new SqliteStorage(':memory:'), true],
  ['postgres', () => new PostgresStorage(postgresUrl ?? ''), Boolean(postgresUrl)],
];

describe.each(factories)('%s storage', (_name, create, enabled) => {
  let storage: Storage;
  // Unique per run so repeated runs against a shared Postgres do not collide.
  const doc = (suffix: string) => `test-${process.pid}-${Date.now()}-${suffix}`;

  beforeEach(async (ctx) => {
    if (!enabled) ctx.skip();
    storage = create();
    await storage.migrate();
  });

  afterEach(async () => {
    if (enabled) await storage.close();
  });

  it('migrates idempotently', async () => {
    await expect(storage.migrate()).resolves.toBeUndefined();
    await expect(storage.ping()).resolves.toBeUndefined();
  });

  it('assigns gap-free sequence numbers per document', async () => {
    const a = doc('a');
    const b = doc('b');
    expect(await storage.appendUpdate(a, Uint8Array.of(1), 'c1')).toBe(1);
    expect(await storage.appendUpdate(a, Uint8Array.of(2), 'c2')).toBe(2);
    expect(await storage.appendUpdate(b, Uint8Array.of(3), 'c1')).toBe(1);
  });

  it('returns updates after a given sequence, in order', async () => {
    const id = doc('since');
    const before = Date.now();
    for (const byte of [10, 20, 30]) {
      await storage.appendUpdate(id, Uint8Array.of(byte, byte + 1), `client-${byte}`);
    }
    const updates = await storage.updatesSince(id, 1);
    expect(updates.map((u) => u.seq)).toEqual([2, 3]);
    expect(updates[0]).toMatchObject({ docId: id, clientId: 'client-20' });
    expect(Array.from(updates[1]!.bytes)).toEqual([30, 31]);
    expect(updates[0]!.createdAt).toBeGreaterThanOrEqual(before);
  });

  it('keeps the latest snapshot', async () => {
    const id = doc('snap');
    expect(await storage.latestSnapshot(id)).toBeUndefined();
    await storage.putSnapshot(id, 2, Uint8Array.of(2));
    await storage.putSnapshot(id, 5, Uint8Array.of(5));
    await storage.putSnapshot(id, 5, Uint8Array.of(5, 5));
    const snapshot = await storage.latestSnapshot(id);
    expect(snapshot?.uptoSeq).toBe(5);
    expect(Array.from(snapshot!.bytes)).toEqual([5, 5]);
  });

  it('serializes concurrent appends', async () => {
    const id = doc('concurrent');
    const seqs = await Promise.all(
      Array.from({ length: 10 }, (_, i) => storage.appendUpdate(id, Uint8Array.of(i), 'c')),
    );
    expect([...seqs].sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
});
