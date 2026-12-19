import pg from 'pg';
import {
  MIGRATIONS_TABLE_SQL,
  NEXT_SEQ_SQL,
  READ_PAGE_SQL,
  postgresMigrations,
} from './migrations.js';
import {
  resolvePageOptions,
  type ReadUpdatesOptions,
  type SnapshotRecord,
  type Storage,
  type UpdatePage,
} from './types.js';

// BIGINT columns hold sequence numbers and millisecond timestamps, both safe as JS numbers.
const toNumber = (value: string | number): number => Number(value);

const READ_PAGE = READ_PAGE_SQL({ doc: '$1', after: '$2', limit: '$3', bytes: '$4' });

export interface PostgresStorageOptions {
  /** Called when an idle pooled connection fails (e.g. the server restarted). */
  onIdleError?: (error: Error) => void;
}

/** Postgres-backed storage, used when `DATABASE_URL` is set (e.g. in Docker Compose). */
export class PostgresStorage implements Storage {
  readonly kind = 'postgres';
  readonly #pool: pg.Pool;

  constructor(connectionString: string, options: PostgresStorageOptions = {}) {
    this.#pool = new pg.Pool({ connectionString, max: 10 });
    // Without a listener an idle client error (database restart, network blip) is thrown as an
    // uncaught exception. The pool discards the broken client and opens a new one on demand.
    this.#pool.on('error', (error) => options.onIdleError?.(error));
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
      // The counter row stays locked until commit, serializing appends to the same document.
      const { rows } = await client.query<{ last_seq: string }>(NEXT_SEQ_SQL('$1'), [docId]);
      const seq = toNumber(rows[0]!.last_seq);
      await client.query(
        'INSERT INTO "update" (doc_id, seq, bytes, client_id, created_at) VALUES ($1, $2, $3, $4, $5)',
        [docId, seq, Buffer.from(bytes), clientId, Date.now()],
      );
      return seq;
    });
  }

  async lastSeq(docId: string): Promise<number> {
    const { rows } = await this.#pool.query<{ last_seq: string }>(
      'SELECT last_seq FROM doc WHERE doc_id = $1',
      [docId],
    );
    return rows[0] ? toNumber(rows[0].last_seq) : 0;
  }

  async readUpdates(
    docId: string,
    afterSeq: number,
    options: ReadUpdatesOptions = {},
  ): Promise<UpdatePage> {
    const { limit, maxBytes } = resolvePageOptions(options);
    const { rows } = await this.#pool.query<{
      seq: string;
      bytes: Buffer;
      client_id: string;
      created_at: string;
    }>(READ_PAGE, [docId, afterSeq, limit, maxBytes]);
    const updates = rows.map((row) => ({
      docId,
      seq: toNumber(row.seq),
      bytes: new Uint8Array(row.bytes),
      clientId: row.client_id,
      createdAt: toNumber(row.created_at),
    }));
    const last = updates.at(-1)?.seq;
    return { updates, hasMore: last !== undefined && last < (await this.lastSeq(docId)) };
  }

  async pruneUpdates(docId: string, uptoSeq: number): Promise<number> {
    const result = await this.#pool.query('DELETE FROM "update" WHERE doc_id = $1 AND seq <= $2', [
      docId,
      uptoSeq,
    ]);
    return result.rowCount ?? 0;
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
