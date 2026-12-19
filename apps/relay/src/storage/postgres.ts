import pg from 'pg';
import {
  CLAIM_KEY_SQL,
  MIGRATIONS_TABLE_SQL,
  NEXT_SEQ_SQL,
  READ_PAGE_SQL,
  postgresMigrations,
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

// BIGINT columns hold sequence numbers and millisecond timestamps, both safe as JS numbers.
const toNumber = (value: string | number): number => Number(value);

/** Default advisory lock key held by the relay that owns the database. */
export const SINGLE_WRITER_LOCK = 4242002;

const READ_PAGE = READ_PAGE_SQL({ doc: '$1', after: '$2', limit: '$3', bytes: '$4' });

export interface PostgresStorageOptions {
  /** Called when an idle pooled connection fails (e.g. the server restarted). */
  onIdleError?: (error: Error) => void;
  /** Advisory lock key for {@link PostgresStorage.claimSingleWriter}; tests use their own. */
  lockKey?: number;
}

/** Postgres-backed storage, used when `DATABASE_URL` is set (e.g. in Docker Compose). */
export class PostgresStorage implements Storage {
  readonly kind = 'postgres';
  readonly #pool: pg.Pool;
  #writerLock: pg.PoolClient | undefined;
  #releaseLock: (() => Promise<void>) | undefined;
  #ownershipLost: Error | undefined;
  readonly #lockKey: number;

  constructor(connectionString: string, options: PostgresStorageOptions = {}) {
    this.#pool = new pg.Pool({ connectionString, max: 10 });
    this.#lockKey = options.lockKey ?? SINGLE_WRITER_LOCK;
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
    if (this.#ownershipLost) return Promise.reject(this.#ownershipLost);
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
    await this.#withTransaction(async (client) => {
      await client.query(
        `INSERT INTO snapshot (doc_id, upto_seq, bytes) VALUES ($1, $2, $3)
         ON CONFLICT (doc_id, upto_seq) DO UPDATE SET bytes = excluded.bytes`,
        [docId, uptoSeq, Buffer.from(bytes)],
      );
      // Only the newest snapshot is ever read; older ones are dead weight.
      await client.query('DELETE FROM snapshot WHERE doc_id = $1 AND upto_seq < $2', [
        docId,
        uptoSeq,
      ]);
    });
  }

  /**
   * Claims this database for the current process: a session-level advisory lock held on a
   * dedicated connection until {@link close}. A second relay pointed at the same database fails
   * to start instead of compacting rooms whose updates it has not seen (ADR 0003).
   */
  async claimSingleWriter(onLost: (error: Error) => void = () => undefined): Promise<void> {
    if (this.#writerLock) return;
    const client = await this.#pool.connect();
    // Without a listener a dropped lock connection is an uncaught error. Losing it also means
    // losing the lock, so from then on this instance refuses every write.
    const lost = (error: Error) => {
      if (this.#writerLock !== client) return;
      this.#writerLock = undefined;
      this.#ownershipLost = error;
      client.off('end', ended);
      client.release(error);
      onLost(error);
    };
    const ended = () => lost(new Error('database connection holding the relay lock ended'));
    client.on('error', lost);
    client.on('end', ended);
    try {
      const { rows } = await client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock($1) AS locked',
        [this.#lockKey],
      );
      if (!rows[0]?.locked) {
        throw new Error('another relay instance is already using this database');
      }
    } catch (error) {
      client.off('error', lost);
      client.off('end', ended);
      client.release();
      throw error;
    }
    this.#writerLock = client;
    this.#releaseLock = async () => {
      client.off('end', ended);
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [this.#lockKey]);
      } catch {
        // The session is going away anyway; destroying it below releases the lock.
      }
      client.off('error', lost);
      // Destroy rather than return the session to the pool, so the lock can never linger.
      client.release(true);
    };
  }

  async latestSnapshot(docId: string): Promise<SnapshotRecord | undefined> {
    const { rows } = await this.#pool.query<{ upto_seq: string; bytes: Buffer }>(
      'SELECT upto_seq, bytes FROM snapshot WHERE doc_id = $1 ORDER BY upto_seq DESC LIMIT 1',
      [docId],
    );
    const row = rows[0];
    return row && { docId, uptoSeq: toNumber(row.upto_seq), bytes: new Uint8Array(row.bytes) };
  }

  async snapshotAt(docId: string, uptoSeq: number): Promise<SnapshotRecord | undefined> {
    const { rows } = await this.#pool.query<{ bytes: Buffer }>(
      'SELECT bytes FROM snapshot WHERE doc_id = $1 AND upto_seq = $2',
      [docId, uptoSeq],
    );
    const row = rows[0];
    return row && { docId, uptoSeq, bytes: new Uint8Array(row.bytes) };
  }

  async roomKey(docId: string): Promise<RoomKeyRecord | undefined> {
    const { rows } = await this.#pool.query<{ epoch: string; verifier: Buffer; base_seq: string }>(
      'SELECT epoch, verifier, base_seq FROM room_key WHERE doc_id = $1',
      [docId],
    );
    const row = rows[0];
    return (
      row && {
        epoch: toNumber(row.epoch),
        verifier: new Uint8Array(row.verifier),
        baseSeq: toNumber(row.base_seq),
      }
    );
  }

  async claimRoomKey(docId: string, verifier: Uint8Array): Promise<boolean> {
    if (this.#ownershipLost) throw this.#ownershipLost;
    const result = await this.#pool.query(CLAIM_KEY_SQL(['$1', '$2', '$1', '$1']), [
      docId,
      Buffer.from(verifier),
    ]);
    return result.rowCount === 1;
  }

  rotateRoomKey(docId: string, rotation: KeyRotationRecord): Promise<boolean> {
    if (this.#ownershipLost) return Promise.reject(this.#ownershipLost);
    return this.#withTransaction(async (client) => {
      const updated = await client.query(
        'UPDATE room_key SET epoch = $1, verifier = $2, base_seq = $3 WHERE doc_id = $4 AND epoch = $5',
        [
          rotation.epoch,
          Buffer.from(rotation.verifier),
          rotation.uptoSeq,
          docId,
          rotation.fromEpoch,
        ],
      );
      if (updated.rowCount !== 1) return false;
      await client.query(
        `INSERT INTO snapshot (doc_id, upto_seq, bytes) VALUES ($1, $2, $3)
         ON CONFLICT (doc_id, upto_seq) DO UPDATE SET bytes = excluded.bytes`,
        [docId, rotation.uptoSeq, Buffer.from(rotation.snapshot)],
      );
      // Snapshots and updates of the old key go: the relay keeps no ciphertext it replaced.
      await client.query('DELETE FROM snapshot WHERE doc_id = $1 AND upto_seq <> $2', [
        docId,
        rotation.uptoSeq,
      ]);
      await client.query('DELETE FROM "update" WHERE doc_id = $1 AND seq <= $2', [
        docId,
        rotation.uptoSeq,
      ]);
      return true;
    });
  }

  putSealedSnapshot(docId: string, checkpoint: SealedCheckpointRecord): Promise<boolean> {
    if (this.#ownershipLost) return Promise.reject(this.#ownershipLost);
    return this.#withTransaction(async (client) => {
      if (checkpoint.uptoSeq <= checkpoint.baseSeq) return false;
      const key = await client.query(
        'SELECT 1 FROM room_key WHERE doc_id = $1 AND epoch = $2 FOR UPDATE',
        [docId, checkpoint.epoch],
      );
      if (key.rowCount !== 1) return false;
      const {
        rows: [base],
      } = await client.query<{ bytes: Buffer }>(
        'SELECT bytes FROM snapshot WHERE doc_id = $1 AND upto_seq = $2',
        [docId, checkpoint.baseSeq],
      );
      const matches =
        base && checkpoint.baseSnapshot
          ? base.bytes.equals(checkpoint.baseSnapshot)
          : !base && !checkpoint.baseSnapshot && checkpoint.baseSeq === 0;
      if (!matches) return false;

      await client.query('UPDATE room_key SET base_seq = $1 WHERE doc_id = $2', [
        checkpoint.baseSeq,
        docId,
      ]);
      await client.query(
        `INSERT INTO snapshot (doc_id, upto_seq, bytes) VALUES ($1, $2, $3)
         ON CONFLICT (doc_id, upto_seq) DO UPDATE SET bytes = excluded.bytes`,
        [docId, checkpoint.uptoSeq, Buffer.from(checkpoint.snapshot)],
      );
      // The base stays (with every update after it): no snapshot replaces history it covers.
      await client.query(
        'DELETE FROM snapshot WHERE doc_id = $1 AND upto_seq <> $2 AND upto_seq <> $3',
        [docId, checkpoint.uptoSeq, checkpoint.baseSeq],
      );
      await client.query('DELETE FROM "update" WHERE doc_id = $1 AND seq <= $2', [
        docId,
        checkpoint.baseSeq,
      ]);
      return true;
    });
  }

  async close(): Promise<void> {
    const release = this.#writerLock ? this.#releaseLock : undefined;
    this.#writerLock = undefined;
    await release?.();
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
