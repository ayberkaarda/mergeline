import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS_TABLE_SQL, sqliteMigrations } from './migrations.js';
import type { SnapshotRecord, Storage, UpdateRecord } from './types.js';

interface UpdateRow {
  doc_id: string;
  seq: number;
  bytes: Uint8Array;
  client_id: string;
  created_at: number;
}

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
      const row = this.#db
        .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM "update" WHERE doc_id = ?')
        .get(docId);
      const next = Number(row?.next ?? 1);
      this.#db
        .prepare(
          'INSERT INTO "update" (doc_id, seq, bytes, client_id, created_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(docId, next, bytes, clientId, Date.now());
      return next;
    });
    return Promise.resolve(seq);
  }

  updatesSince(docId: string, afterSeq: number): Promise<UpdateRecord[]> {
    const rows = this.#db
      .prepare(
        'SELECT doc_id, seq, bytes, client_id, created_at FROM "update" WHERE doc_id = ? AND seq > ? ORDER BY seq',
      )
      .all(docId, afterSeq) as unknown as UpdateRow[];
    return Promise.resolve(
      rows.map((row) => ({
        docId: row.doc_id,
        seq: Number(row.seq),
        bytes: new Uint8Array(row.bytes),
        clientId: row.client_id,
        createdAt: Number(row.created_at),
      })),
    );
  }

  putSnapshot(docId: string, uptoSeq: number, bytes: Uint8Array): Promise<void> {
    this.#db
      .prepare(
        `INSERT INTO snapshot (doc_id, upto_seq, bytes) VALUES (?, ?, ?)
         ON CONFLICT (doc_id, upto_seq) DO UPDATE SET bytes = excluded.bytes`,
      )
      .run(docId, uptoSeq, bytes);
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
