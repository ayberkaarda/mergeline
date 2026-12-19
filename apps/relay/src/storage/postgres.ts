import pg from 'pg';
import { MIGRATIONS_TABLE_SQL, postgresMigrations } from './migrations.js';
import type { SnapshotRecord, Storage, UpdateRecord } from './types.js';

// BIGINT columns hold sequence numbers and millisecond timestamps, both safe as JS numbers.
const toNumber = (value: string | number): number => Number(value);

/** Postgres-backed storage, used when `DATABASE_URL` is set (e.g. in Docker Compose). */
export class PostgresStorage implements Storage {
  readonly kind = 'postgres';
  readonly #pool: pg.Pool;

  constructor(connectionString: string) {
    this.#pool = new pg.Pool({ connectionString, max: 10 });
  }

  async migrate(): Promise<void> {
    await this.#withTransaction(async (client) => {
      // Serialize concurrent migrators (e.g. several relay replicas starting at once).
      await client.query('SELECT pg_advisory_xact_lock(4242001)');
      await client.query(MIGRATIONS_TABLE_SQL);
      const { rows } = await client.query<{ version: number }>(
        'SELECT version FROM schema_migrations',
      );
      const applied = new Set(rows.map((row) => row.version));
      for (const migration of postgresMigrations) {
        if (applied.has(migration.version)) continue;
        await client.query(migration.sql);
        await client.query(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES ($1, $2, $3)',
          [migration.version, migration.name, Date.now()],
        );
      }
    });
  }

  async ping(): Promise<void> {
    await this.#pool.query('SELECT 1');
  }

  appendUpdate(docId: string, bytes: Uint8Array, clientId: string): Promise<number> {
    return this.#withTransaction(async (client) => {
      // Per-document lock so concurrent appends get distinct, gap-free sequence numbers.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [docId]);
      const { rows } = await client.query<{ seq: string }>(
        `INSERT INTO "update" (doc_id, seq, bytes, client_id, created_at)
         SELECT $1, COALESCE(MAX(seq), 0) + 1, $2, $3, $4 FROM "update" WHERE doc_id = $1
         RETURNING seq`,
        [docId, Buffer.from(bytes), clientId, Date.now()],
      );
      return toNumber(rows[0]!.seq);
    });
  }

  async updatesSince(docId: string, afterSeq: number): Promise<UpdateRecord[]> {
    const { rows } = await this.#pool.query<{
      seq: string;
      bytes: Buffer;
      client_id: string;
      created_at: string;
    }>(
      'SELECT seq, bytes, client_id, created_at FROM "update" WHERE doc_id = $1 AND seq > $2 ORDER BY seq',
      [docId, afterSeq],
    );
    return rows.map((row) => ({
      docId,
      seq: toNumber(row.seq),
      bytes: new Uint8Array(row.bytes),
      clientId: row.client_id,
      createdAt: toNumber(row.created_at),
    }));
  }

  async putSnapshot(docId: string, uptoSeq: number, bytes: Uint8Array): Promise<void> {
    await this.#pool.query(
      `INSERT INTO snapshot (doc_id, upto_seq, bytes) VALUES ($1, $2, $3)
       ON CONFLICT (doc_id, upto_seq) DO UPDATE SET bytes = excluded.bytes`,
      [docId, uptoSeq, Buffer.from(bytes)],
    );
  }

  async latestSnapshot(docId: string): Promise<SnapshotRecord | undefined> {
    const { rows } = await this.#pool.query<{ upto_seq: string; bytes: Buffer }>(
      'SELECT upto_seq, bytes FROM snapshot WHERE doc_id = $1 ORDER BY upto_seq DESC LIMIT 1',
      [docId],
    );
    const row = rows[0];
    return row && { docId, uptoSeq: toNumber(row.upto_seq), bytes: new Uint8Array(row.bytes) };
  }

  async close(): Promise<void> {
    await this.#pool.end();
  }

  async #withTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}
