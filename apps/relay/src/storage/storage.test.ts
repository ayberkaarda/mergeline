import pg from 'pg';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATIONS_TABLE_SQL, sqliteMigrations } from './migrations.js';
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
  const append = async (docId: string, count: number, size = 1) => {
    for (let i = 0; i < count; i++) {
      await storage.appendUpdate(docId, new Uint8Array(size).fill(i % 256), `client-${i}`);
    }
  };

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

  it('assigns sequence numbers per document', async () => {
    const a = doc('a');
    const b = doc('b');
    expect(await storage.lastSeq(a)).toBe(0);
    expect(await storage.appendUpdate(a, Uint8Array.of(1), 'c1')).toBe(1);
    expect(await storage.appendUpdate(a, Uint8Array.of(2), 'c2')).toBe(2);
    expect(await storage.appendUpdate(b, Uint8Array.of(3), 'c1')).toBe(1);
    expect(await storage.lastSeq(a)).toBe(2);
  });

  it('reads updates after a given sequence, in order', async () => {
    const id = doc('since');
    const before = Date.now();
    for (const byte of [10, 20, 30]) {
      await storage.appendUpdate(id, Uint8Array.of(byte, byte + 1), `client-${byte}`);
    }
    const { updates, hasMore } = await storage.readUpdates(id, 1);
    expect(hasMore).toBe(false);
    expect(updates.map((u) => u.seq)).toEqual([2, 3]);
    expect(updates[0]).toMatchObject({ docId: id, clientId: 'client-20' });
    expect(Array.from(updates[1]!.bytes)).toEqual([30, 31]);
    expect(updates[0]!.createdAt).toBeGreaterThanOrEqual(before);
    expect(await storage.readUpdates(id, 3)).toEqual({ updates: [], hasMore: false });
  });

  it('pages by row limit', async () => {
    const id = doc('limit');
    await append(id, 5);
    const pages: number[][] = [];
    let after = 0;
    for (;;) {
      const page = await storage.readUpdates(id, after, { limit: 2 });
      pages.push(page.updates.map((u) => u.seq));
      if (!page.hasMore) break;
      after = page.updates.at(-1)!.seq;
    }
    expect(pages).toEqual([[1, 2], [3, 4], [5]]);
  });

  it('pages by byte budget and always makes progress', async () => {
    const id = doc('bytes');
    await append(id, 4, 100);
    const first = await storage.readUpdates(id, 0, { maxBytes: 250 });
    expect(first.updates.map((u) => u.seq)).toEqual([1, 2]);
    expect(first.hasMore).toBe(true);
    const oversized = await storage.readUpdates(id, 2, { maxBytes: 10 });
    expect(oversized.updates.map((u) => u.seq)).toEqual([3]);
    expect(oversized.hasMore).toBe(true);
  });

  it('rejects invalid page options', async () => {
    await expect(storage.readUpdates(doc('x'), 0, { limit: 0 })).rejects.toThrow(RangeError);
    await expect(storage.readUpdates(doc('x'), 0, { maxBytes: -1 })).rejects.toThrow(RangeError);
  });

  it('never reuses sequence numbers after covered updates are pruned', async () => {
    const id = doc('prune');
    await append(id, 3);
    await storage.putSnapshot(id, 3, Uint8Array.of(9));
    expect(await storage.pruneUpdates(id, 3)).toBe(3);
    expect((await storage.readUpdates(id, 0)).updates).toEqual([]);
    expect(await storage.appendUpdate(id, Uint8Array.of(4), 'c')).toBe(4);
    const { updates } = await storage.readUpdates(id, 3);
    expect(updates.map((u) => u.seq)).toEqual([4]);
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

  it('keeps the latest snapshot only', async () => {
    const id = doc('retention');
    await storage.putSnapshot(id, 2, Uint8Array.of(2));
    await storage.putSnapshot(id, 7, Uint8Array.of(7));
    // Pretend the newest one is gone: no older snapshot may be left behind.
    await storage.putSnapshot(id, 1, Uint8Array.of(1));
    expect((await storage.latestSnapshot(id))?.uptoSeq).toBe(7);
  });

  it('claims a key only for a document without data, and rotates it atomically', async () => {
    const fresh = doc('key-fresh');
    const used = doc('key-used');
    const verifier = new Uint8Array(32).fill(1);
    expect(await storage.roomKey(fresh)).toBeUndefined();
    expect(await storage.claimRoomKey(fresh, verifier)).toBe(true);
    expect(await storage.claimRoomKey(fresh, new Uint8Array(32))).toBe(false);
    expect(await storage.roomKey(fresh)).toEqual({ epoch: 0, verifier, baseSeq: 0 });

    await append(used, 1);
    expect(await storage.claimRoomKey(used, verifier)).toBe(false);
    expect(await storage.roomKey(used)).toBeUndefined();

    await append(fresh, 3);
    await storage.putSnapshot(fresh, 1, Uint8Array.of(9));
    const next = new Uint8Array(32).fill(2);
    const rotation = { epoch: 1, verifier: next, uptoSeq: 3, snapshot: Uint8Array.of(7, 7) };
    expect(await storage.rotateRoomKey(fresh, { ...rotation, fromEpoch: 1 })).toBe(false);
    expect(await storage.roomKey(fresh)).toEqual({ epoch: 0, verifier, baseSeq: 0 });
    expect(await storage.rotateRoomKey(fresh, { ...rotation, fromEpoch: 0 })).toBe(true);
    expect(await storage.roomKey(fresh)).toEqual({ epoch: 1, verifier: next, baseSeq: 3 });
    expect(await storage.latestSnapshot(fresh)).toEqual({
      docId: fresh,
      uptoSeq: 3,
      bytes: Uint8Array.of(7, 7),
    });
    expect((await storage.readUpdates(fresh, 0)).updates).toHaveLength(0);
    // Sequence numbers keep counting after the rotation.
    expect(await storage.appendUpdate(fresh, Uint8Array.of(1), 'c')).toBe(4);
  });

  it('keeps the recovery base an encrypted snapshot names, and nothing older', async () => {
    const id = doc('sealed-base');
    const verifier = new Uint8Array(32).fill(3);
    expect(await storage.claimRoomKey(id, verifier)).toBe(true);
    await append(id, 6);
    const put = (
      baseSeq: number,
      uptoSeq: number,
      epoch = 0,
      baseSnapshot = baseSeq === 0 ? undefined : Uint8Array.of(baseSeq),
    ) =>
      storage.putSealedSnapshot(id, {
        epoch,
        baseSeq,
        baseSnapshot,
        uptoSeq,
        snapshot: Uint8Array.of(uptoSeq),
      });
    expect(await put(0, 2, 1)).toBe(false); // another key epoch
    expect(await put(0, 2)).toBe(true);
    expect((await storage.readUpdates(id, 0)).updates).toHaveLength(6);
    expect(await put(2, 4, 0, Uint8Array.of(9))).toBe(false);
    expect((await storage.roomKey(id))?.baseSeq).toBe(0);
    expect((await storage.readUpdates(id, 0)).updates).toHaveLength(6);
    expect(await put(2, 4)).toBe(true);
    expect((await storage.roomKey(id))?.baseSeq).toBe(2);
    expect((await storage.snapshotAt(id, 2))?.bytes).toEqual(Uint8Array.of(2));
    expect((await storage.latestSnapshot(id))?.uptoSeq).toBe(4);
    expect((await storage.readUpdates(id, 0)).updates.map((u) => u.seq)).toEqual([3, 4, 5, 6]);
    // Naming the base again replaces the newest checkpoint and keeps the base.
    expect(await put(2, 5)).toBe(true);
    expect(await storage.snapshotAt(id, 4)).toBeUndefined();
    expect((await storage.snapshotAt(id, 2))?.uptoSeq).toBe(2);
    expect((await storage.latestSnapshot(id))?.uptoSeq).toBe(5);
  });

  it('serializes concurrent appends', async () => {
    const id = doc('concurrent');
    const seqs = await Promise.all(
      Array.from({ length: 10 }, (_, i) => storage.appendUpdate(id, Uint8Array.of(i), 'c')),
    );
    expect([...seqs].sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
});

interface Injected {
  storage: Storage;
  /** Makes the next `op` on `table` for `docId` fail inside its transaction. */
  inject(table: 'snapshot' | 'update', op: 'INSERT' | 'DELETE', docId: string): Promise<void>;
  clear(): Promise<void>;
  close(): Promise<void>;
}

async function sqliteInjected(): Promise<Injected> {
  const dir = mkdtempSync(join(tmpdir(), 'mergeline-'));
  const path = join(dir, 'inject.db');
  const storage = new SqliteStorage(path);
  await storage.migrate();
  const side = new DatabaseSync(path);
  const triggers: string[] = [];
  return {
    storage,
    inject: (table, op, docId) => {
      const name = `fail_${triggers.length}`;
      const row = op === 'INSERT' ? 'NEW' : 'OLD';
      side.exec(
        `CREATE TRIGGER ${name} BEFORE ${op} ON "${table}" WHEN ${row}.doc_id = '${docId}'
         BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`,
      );
      triggers.push(name);
      return Promise.resolve();
    },
    clear: () => {
      for (const name of triggers.splice(0)) side.exec(`DROP TRIGGER ${name}`);
      return Promise.resolve();
    },
    close: async () => {
      side.close();
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function postgresInjected(): Promise<Injected> {
  const storage = new PostgresStorage(postgresUrl ?? '');
  await storage.migrate();
  const side = new pg.Client({ connectionString: postgresUrl });
  await side.connect();
  await side.query(`CREATE OR REPLACE FUNCTION mergeline_injected_failure() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'injected failure'; END $$ LANGUAGE plpgsql`);
  const triggers: Array<[string, string]> = [];
  return {
    storage,
    inject: async (table, op, docId) => {
      const name = `fail_${process.pid}_${triggers.length}_${Date.now()}`;
      const row = op === 'INSERT' ? 'NEW' : 'OLD';
      await side.query(
        `CREATE TRIGGER ${name} BEFORE ${op} ON "${table}" FOR EACH ROW
         WHEN (${row}.doc_id = '${docId}') EXECUTE FUNCTION mergeline_injected_failure()`,
      );
      triggers.push([name, table]);
    },
    clear: async () => {
      for (const [name, table] of triggers.splice(0)) {
        await side.query(`DROP TRIGGER ${name} ON "${table}"`);
      }
    },
    close: async () => {
      await side.end();
      await storage.close();
    },
  };
}

const injectedFactories: Array<[string, () => Promise<Injected>, boolean]> = [
  ['sqlite', sqliteInjected, true],
  ['postgres', postgresInjected, Boolean(postgresUrl)],
];

describe.each(injectedFactories)('%s key rotation and snapshot rollback', (_name, open, on) => {
  let db: Injected;
  const doc = (suffix: string) => `rollback-${process.pid}-${Date.now()}-${suffix}`;
  // Every mutation after the key row: a failure at any of them must leave nothing changed.
  const steps = [
    ['snapshot', 'INSERT'],
    ['snapshot', 'DELETE'],
    ['update', 'DELETE'],
  ] as const;

  beforeEach(async (ctx) => {
    if (!on) ctx.skip();
    db = await open();
  });
  afterEach(async () => {
    if (on) await db.close();
  });

  /** A sealed document with updates 1..4 and checkpoints at 1 (base) and 2. */
  async function prepared(id: string) {
    const { storage } = db;
    const verifier = new Uint8Array(32).fill(1);
    await storage.claimRoomKey(id, verifier);
    for (let i = 0; i < 4; i++) await storage.appendUpdate(id, Uint8Array.of(i), 'c');
    await storage.putSealedSnapshot(id, {
      epoch: 0,
      baseSeq: 0,
      baseSnapshot: undefined,
      uptoSeq: 1,
      snapshot: Uint8Array.of(1),
    });
    await storage.putSealedSnapshot(id, {
      epoch: 0,
      baseSeq: 1,
      baseSnapshot: Uint8Array.of(1),
      uptoSeq: 2,
      snapshot: Uint8Array.of(2),
    });
    return { verifier, state: await state(id) };
  }

  async function state(id: string) {
    const { storage } = db;
    return {
      key: await storage.roomKey(id),
      base: await storage.snapshotAt(id, 1),
      latest: await storage.latestSnapshot(id),
      updates: (await storage.readUpdates(id, 0)).updates.map((u) => u.seq),
    };
  }

  for (const [table, op] of steps) {
    it(`rolls a rotation back when ${op} on ${table} fails`, async () => {
      const id = doc(`rotate-${table}-${op}`);
      const { state: before } = await prepared(id);
      await db.inject(table, op, id);
      await expect(
        db.storage.rotateRoomKey(id, {
          fromEpoch: 0,
          epoch: 1,
          verifier: new Uint8Array(32).fill(9),
          uptoSeq: 4,
          snapshot: Uint8Array.of(4),
        }),
      ).rejects.toThrow(/injected failure/);
      expect(await state(id)).toEqual(before);
      await db.clear();
    });

    it(`rolls a sealed snapshot back when ${op} on ${table} fails`, async () => {
      const id = doc(`snapshot-${table}-${op}`);
      const { state: before } = await prepared(id);
      await db.inject(table, op, id);
      await expect(
        db.storage.putSealedSnapshot(id, {
          epoch: 0,
          baseSeq: 2,
          baseSnapshot: Uint8Array.of(2),
          uptoSeq: 4,
          snapshot: Uint8Array.of(4),
        }),
      ).rejects.toThrow(/injected failure/);
      expect(await state(id)).toEqual(before);
      await db.clear();
    });
  }
});

function uniqueLockKey(): number {
  return 100_000 + Math.floor(Math.random() * 1_000_000_000);
}

describe.skipIf(!postgresUrl)('postgres single writer', () => {
  it('lets only one relay claim a database at a time', async () => {
    // A key of its own, so parallel test files never contend for the relay's lock.
    const lockKey = uniqueLockKey();
    const first = new PostgresStorage(postgresUrl ?? '', { lockKey });
    const second = new PostgresStorage(postgresUrl ?? '', { lockKey });
    try {
      await first.claimSingleWriter();
      await expect(second.claimSingleWriter()).rejects.toThrow(/another relay/);
      await first.close();
      await expect(second.claimSingleWriter()).resolves.toBeUndefined();
    } finally {
      await first.close().catch(() => undefined);
      await second.close();
    }
  });
});

describe.skipIf(!postgresUrl)('postgres lock loss', () => {
  it('reports losing the lock and refuses further writes', async () => {
    const lockKey = uniqueLockKey();
    const storage = new PostgresStorage(postgresUrl ?? '', { lockKey });
    await storage.migrate();
    let lost: Error | undefined;
    await storage.claimSingleWriter((error) => (lost = error));
    try {
      // Kill the backend that holds the advisory lock.
      const client = new pg.Client({ connectionString: postgresUrl });
      await client.connect();
      await client.query(
        `SELECT pg_terminate_backend(pid) FROM pg_locks
         WHERE locktype = 'advisory' AND objid = $1 AND pid <> pg_backend_pid()`,
        [lockKey],
      );
      await client.end();
      for (let i = 0; i < 100 && !lost; i++) await new Promise((done) => setTimeout(done, 20));
      expect(lost).toBeDefined();
      await expect(storage.appendUpdate('lock-lost', Uint8Array.of(1), 'c')).rejects.toThrow();
    } finally {
      await storage.close();
    }
  });
});

describe('sqlite migration to v3', () => {
  it('starts the sequence counter after a snapshot whose updates were pruned', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mergeline-'));
    const path = join(dir, 'v2.db');
    try {
      const v2 = new DatabaseSync(path);
      v2.exec(MIGRATIONS_TABLE_SQL);
      for (const migration of sqliteMigrations.slice(0, 2)) {
        v2.exec(migration.sql);
        v2.prepare('INSERT INTO schema_migrations VALUES (?, ?, 0)').run(
          migration.version,
          migration.name,
        );
      }
      v2.prepare('INSERT INTO snapshot VALUES (?, ?, ?)').run('pruned', 5, Uint8Array.of(1));
      v2.prepare('INSERT INTO snapshot VALUES (?, ?, ?)').run('mixed', 3, Uint8Array.of(1));
      v2.prepare('INSERT INTO doc VALUES (?, ?)').run('mixed', 9);
      v2.close();

      const storage = new SqliteStorage(path);
      await storage.migrate();
      expect(await storage.lastSeq('pruned')).toBe(5);
      expect(await storage.appendUpdate('pruned', Uint8Array.of(6), 'c')).toBe(6);
      expect(await storage.lastSeq('mixed')).toBe(9);
      await storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('sqlite migration from v1', () => {
  it('seeds the sequence counter from existing updates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mergeline-'));
    const path = join(dir, 'v1.db');
    try {
      const v1 = new DatabaseSync(path);
      v1.exec(MIGRATIONS_TABLE_SQL);
      v1.exec(sqliteMigrations[0]!.sql);
      v1.prepare('INSERT INTO schema_migrations VALUES (1, ?, 0)').run('init');
      const insert = v1.prepare('INSERT INTO "update" VALUES (?, ?, ?, ?, 0)');
      insert.run('legacy', 1, Uint8Array.of(1), 'c');
      insert.run('legacy', 2, Uint8Array.of(2), 'c');
      v1.close();

      const storage = new SqliteStorage(path);
      await storage.migrate();
      expect(await storage.lastSeq('legacy')).toBe(2);
      expect(await storage.appendUpdate('legacy', Uint8Array.of(3), 'c')).toBe(3);
      await storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
