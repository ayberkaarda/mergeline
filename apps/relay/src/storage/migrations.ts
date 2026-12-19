export interface Migration {
  version: number;
  name: string;
  sql: string;
}

interface Dialect {
  blob: string;
  bigint: string;
  /** Two-argument maximum: `MAX` in SQLite, `GREATEST` in Postgres. */
  greatest: string;
}

/**
 * Schema migrations, applied in order. `update` is a reserved word in SQL, so the table name is
 * always quoted. The statements run unchanged on SQLite and Postgres apart from column types.
 */
function migrations(types: Dialect): Migration[] {
  return [
    {
      version: 1,
      name: 'init',
      sql: `
        CREATE TABLE IF NOT EXISTS "update" (
          doc_id     TEXT NOT NULL,
          seq        ${types.bigint} NOT NULL,
          bytes      ${types.blob} NOT NULL,
          client_id  TEXT NOT NULL,
          created_at ${types.bigint} NOT NULL,
          PRIMARY KEY (doc_id, seq)
        );
        CREATE TABLE IF NOT EXISTS snapshot (
          doc_id   TEXT NOT NULL,
          upto_seq ${types.bigint} NOT NULL,
          bytes    ${types.blob} NOT NULL,
          PRIMARY KEY (doc_id, upto_seq)
        );
      `,
    },
    {
      // Sequence numbers come from a per-document counter rather than MAX(seq), so pruning
      // updates that a snapshot covers can never cause a number to be handed out twice.
      version: 2,
      name: 'doc_sequence_counter',
      sql: `
        CREATE TABLE IF NOT EXISTS doc (
          doc_id   TEXT PRIMARY KEY,
          last_seq ${types.bigint} NOT NULL
        );
        INSERT INTO doc (doc_id, last_seq)
          SELECT doc_id, MAX(seq) FROM "update" WHERE true GROUP BY doc_id
          ON CONFLICT (doc_id) DO NOTHING;
      `,
    },
    {
      // A document whose covered updates were pruned may have no update rows left: its counter
      // must start after the snapshot, or new updates would get numbers hydration skips.
      version: 3,
      name: 'doc_sequence_counter_from_snapshots',
      sql: `
        INSERT INTO doc (doc_id, last_seq)
          SELECT doc_id, MAX(upto_seq) FROM snapshot WHERE true GROUP BY doc_id
          ON CONFLICT (doc_id) DO UPDATE
            SET last_seq = ${types.greatest}(doc.last_seq, excluded.last_seq);
      `,
    },
    {
      // End-to-end encrypted documents: the relay keeps the key epoch and the SHA-256 of the
      // access proof, never the key, and the recovery base: the oldest checkpoint it keeps,
      // with every update after it (0 = the start of the log).
      version: 4,
      name: 'room_key',
      sql: `
        CREATE TABLE IF NOT EXISTS room_key (
          doc_id   TEXT PRIMARY KEY,
          epoch    ${types.bigint} NOT NULL,
          verifier ${types.blob} NOT NULL,
          base_seq ${types.bigint} NOT NULL DEFAULT 0
        );
      `,
    },
  ];
}

export const sqliteMigrations: readonly Migration[] = migrations({
  blob: 'BLOB',
  bigint: 'INTEGER',
  greatest: 'MAX',
});

export const postgresMigrations: readonly Migration[] = migrations({
  blob: 'BYTEA',
  bigint: 'BIGINT',
  greatest: 'GREATEST',
});

export const MIGRATIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at BIGINT NOT NULL
  )
`;

/**
 * Claims a document for end-to-end encryption at epoch 0, only while it has neither a key nor
 * any stored update or snapshot. Parameters: document id, verifier, document id, document id.
 */
export const CLAIM_KEY_SQL = (p: [string, string, string, string]) => `
  INSERT INTO room_key (doc_id, epoch, verifier, base_seq)
  SELECT ${p[0]}, 0, ${p[1]}, 0
  WHERE NOT EXISTS (SELECT 1 FROM doc WHERE doc_id = ${p[2]} AND last_seq > 0)
    AND NOT EXISTS (SELECT 1 FROM snapshot WHERE doc_id = ${p[3]})
  ON CONFLICT (doc_id) DO NOTHING
`;

/** Takes the next sequence number for a document; `$1`/`?` is the document id. */
export const NEXT_SEQ_SQL = (param: string) => `
  INSERT INTO doc (doc_id, last_seq) VALUES (${param}, 1)
  ON CONFLICT (doc_id) DO UPDATE SET last_seq = doc.last_seq + 1
  RETURNING last_seq
`;

/**
 * One page of the update log, bounded by row count and by a running byte total. The first row
 * is always included so readers make progress past an update larger than the budget.
 */
export const READ_PAGE_SQL = (p: { doc: string; after: string; limit: string; bytes: string }) => `
  SELECT seq, bytes, client_id, created_at FROM (
    SELECT seq, bytes, client_id, created_at,
           SUM(LENGTH(bytes)) OVER (ORDER BY seq) AS running,
           ROW_NUMBER() OVER (ORDER BY seq) AS rn
    FROM "update"
    WHERE doc_id = ${p.doc} AND seq > ${p.after}
    ORDER BY seq
    LIMIT ${p.limit}
  ) page
  WHERE running <= ${p.bytes} OR rn = 1
  ORDER BY seq
`;
