import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CLAIM_KEY_SQL,
  MIGRATIONS_TABLE_SQL,
  NEXT_SEQ_SQL,
  READ_PAGE_SQL,
  sqliteMigrations,
} from './migrations.js';
import {
  type KeyRotationRecord,
  type RoomKeyRecord,
  resolvePageOptions,
  type SealedCheckpointRecord,
  type ReadUpdatesOptions,
  type SnapshotRecord,
  type Storage,
  type UpdatePage,
} from './types.js';

interface UpdateRow {
  seq: number;
  bytes: Uint8Array;
  client_id: string;
  created_at: number;
}

const READ_PAGE = READ_PAGE_SQL({ doc: '?', after: '?', limit: '?', bytes: '?' });

/** SQLite-backed storage for local development and single-node deployments. */
export class SqliteStorage implements Storage {
  readonly kind = 'sqlite';
  readonly #db: DatabaseSync;

  /** @param path a file path, or `:memory:` for an ephemeral database */
  constructor(path: string) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  }

  migrate(): Promise<void> {
    this.#db.exec(MIGRATIONS_TABLE_SQL);
    const applied = new Set(
      this.#db
        .prepare('SELECT version FROM schema_migrations')
        .all()
        .map((row) => Number(row.version)),
    );
    for (const migration of sqliteMigrations) {
      if (applied.has(migration.version)) continue;
      this.#transaction(() => {
        this.#db.exec(migration.sql);
        this.#db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, Date.now());
      });
    }
    return Promise.resolve();
  }

  ping(): Promise<void> {
    this.#db.prepare('SELECT 1').get();
    return Promise.resolve();
  }

  appendUpdate(docId: string, bytes: Uint8Array, clientId: string): Promise<number> {
    const seq = this.#transaction(() => {
      const row = this.#db.prepare(NEXT_SEQ_SQL('?')).get(docId);
      const next = Number(row?.last_seq);
      this.#db
        .prepare(
          'INSERT INTO "update" (doc_id, seq, bytes, client_id, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(docId, next, bytes, clientId, Date.now());
      return next;
    });
    return Promise.resolve(seq);
  }

  lastSeq(docId: string): Promise<number> {
    const row = this.#db.prepare('SELECT last_seq FROM doc WHERE doc_id = ?').get(docId);
    return Promise.resolve(Number(row?.last_seq ?? 0));
  }

  async readUpdates(
    docId: string,
    afterSeq: number,
    options: ReadUpdatesOptions = {},
  ): Promise<UpdatePage> {
    const { limit, maxBytes } = resolvePageOptions(options);
    const rows = this.#db
      .prepare(READ_PAGE)
      .all(docId, afterSeq, limit, maxBytes) as unknown as UpdateRow[];
    const updates = rows.map((row) => ({
      docId,
      seq: Number(row.seq),
      bytes: new Uint8Array(row.bytes),
      clientId: row.client_id,
      createdAt: Number(row.created_at),
    }));
    const last = updates.at(-1)?.seq;
    return { updates, hasMore: last !== undefined && last < (await this.lastSeq(docId)) };
  }

  pruneUpdates(docId: string, uptoSeq: number): Promise<number> {
    const result = this.#db
      .prepare('DELETE FROM "update" WHERE doc_id = ? AND seq <= ?')
      .run(docId, uptoSeq);
    return Promise.resolve(Number(result.changes));
  }

  putSnapshot(docId: string, uptoSeq: number, bytes: Uint8Array): Promise<void> {
    this.#transaction(() => {
      this.#db
        .prepare(
          `INSERT INTO snapshot (doc_id, upto_seq, bytes) VALUES (?, ?, ?)
           ON CONFLICT (doc_id, upto_seq) DO UPDATE SET bytes = excluded.bytes`,
        )
        .run(docId, uptoSeq, bytes);
      // Only the newest snapshot is ever read; older ones are dead weight.
      this.#db
        .prepare('DELETE FROM snapshot WHERE doc_id = ? AND upto_seq < ?')
        .run(docId, uptoSeq);
    });
    return Promise.resolve();
  }

  latestSnapshot(docId: string): Promise<SnapshotRecord | undefined> {
    const row = this.#db
      .prepare(
        'SELECT upto_seq, bytes FROM snapshot WHERE doc_id = ? ORDER BY upto_seq DESC LIMIT 1',
      )
      .get(docId) as { upto_seq: number; bytes: Uint8Array } | undefined;
    return Promise.resolve(
      row && { docId, uptoSeq: Number(row.upto_seq), bytes: new Uint8Array(row.bytes) },
    );
  }

  snapshotAt(docId: string, uptoSeq: number): Promise<SnapshotRecord | undefined> {
    const row = this.#db
      .prepare('SELECT bytes FROM snapshot WHERE doc_id = ? AND upto_seq = ?')
      .get(docId, uptoSeq) as { bytes: Uint8Array } | undefined;
    return Promise.resolve(row && { docId, uptoSeq, bytes: new Uint8Array(row.bytes) });
  }

  roomKey(docId: string): Promise<RoomKeyRecord | undefined> {
    const row = this.#db
      .prepare('SELECT epoch, verifier, base_seq FROM room_key WHERE doc_id = ?')
      .get(docId) as { epoch: number; verifier: Uint8Array; base_seq: number } | undefined;
    return Promise.resolve(
      row && {
        epoch: Number(row.epoch),
        verifier: new Uint8Array(row.verifier),
        baseSeq: Number(row.base_seq),
      },
    );
  }

  claimRoomKey(docId: string, verifier: Uint8Array): Promise<boolean> {
    const result = this.#db
      .prepare(CLAIM_KEY_SQL(['?', '?', '?', '?']))
      .run(docId, verifier, docId, docId);
    return Promise.resolve(Number(result.changes) === 1);
  }

  rotateRoomKey(docId: string, rotation: KeyRotationRecord): Promise<boolean> {
    return settle(() =>
      this.#transaction(() => {
        const updated = this.#db
          .prepare(
            'UPDATE room_key SET epoch = ?, verifier = ?, base_seq = ? WHERE doc_id = ? AND epoch = ?',
          )
          .run(rotation.epoch, rotation.verifier, rotation.uptoSeq, docId, rotation.fromEpoch);
        if (Number(updated.changes) !== 1) return false;
        this.#db
          .prepare(
            `INSERT INTO snapshot (doc_id, upto_seq, bytes) VALUES (?, ?, ?)
           ON CONFLICT (doc_id, upto_seq) DO UPDATE SET bytes = excluded.bytes`,
          )
          .run(docId, rotation.uptoSeq, rotation.snapshot);
        // Snapshots and updates of the old key go: the relay keeps no ciphertext it replaced.
        this.#db
          .prepare('DELETE FROM snapshot WHERE doc_id = ? AND upto_seq <> ?')
          .run(docId, rotation.uptoSeq);
        this.#db
          .prepare('DELETE FROM "update" WHERE doc_id = ? AND seq <= ?')
          .run(docId, rotation.uptoSeq);
        return true;
      }),
    );
  }

  putSealedSnapshot(docId: string, checkpoint: SealedCheckpointRecord): Promise<boolean> {
    return settle(() =>
      this.#transaction(() => {
        if (checkpoint.uptoSeq <= checkpoint.baseSeq) return false;
        const base = this.#db
          .prepare('SELECT bytes FROM snapshot WHERE doc_id = ? AND upto_seq = ?')
          .get(docId, checkpoint.baseSeq) as { bytes: Uint8Array } | undefined;
        const matches =
          base && checkpoint.baseSnapshot
            ? Buffer.compare(base.bytes, checkpoint.baseSnapshot) === 0
            : !base && !checkpoint.baseSnapshot && checkpoint.baseSeq === 0;
        if (!matches) return false;

        const updated = this.#db
          .prepare('UPDATE room_key SET base_seq = ? WHERE doc_id = ? AND epoch = ?')
          .run(checkpoint.baseSeq, docId, checkpoint.epoch);
        if (Number(updated.changes) !== 1) return false;
        this.#db
          .prepare(
            `INSERT INTO snapshot (doc_id, upto_seq, bytes) VALUES (?, ?, ?)
           ON CONFLICT (doc_id, upto_seq) DO UPDATE SET bytes = excluded.bytes`,
          )
          .run(docId, checkpoint.uptoSeq, checkpoint.snapshot);
        // The base stays (with every update after it): no snapshot replaces history it covers.
        this.#db
          .prepare('DELETE FROM snapshot WHERE doc_id = ? AND upto_seq <> ? AND upto_seq <> ?')
          .run(docId, checkpoint.uptoSeq, checkpoint.baseSeq);
        this.#db
          .prepare('DELETE FROM "update" WHERE doc_id = ? AND seq <= ?')
          .run(docId, checkpoint.baseSeq);
        return true;
      }),
    );
  }

  close(): Promise<void> {
    this.#db.close();
    return Promise.resolve();
  }

  #transaction<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }
}

/** Runs synchronous database work as a promise that rejects (instead of throwing) on failure. */
function settle<T>(work: () => T): Promise<T> {
  try {
    return Promise.resolve(work());
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}
