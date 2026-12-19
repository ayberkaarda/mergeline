export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * Schema migrations, applied in order. `update` is a reserved word in SQL, so the table name is
 * always quoted. The statements are written to run unchanged on SQLite and Postgres, except for
 * the column types, which differ per dialect.
 */
function initSchema(types: { blob: string; bigint: string }): string {
  return `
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
  `;
}

export const sqliteMigrations: readonly Migration[] = [
  { version: 1, name: 'init', sql: initSchema({ blob: 'BLOB', bigint: 'INTEGER' }) },
];

export const postgresMigrations: readonly Migration[] = [
  { version: 1, name: 'init', sql: initSchema({ blob: 'BYTEA', bigint: 'BIGINT' }) },
];

export const MIGRATIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at BIGINT NOT NULL
  )
`;
