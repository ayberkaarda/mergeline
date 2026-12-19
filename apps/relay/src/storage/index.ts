import type { RelayConfig } from '../config.js';
import { PostgresStorage } from './postgres.js';
import { SqliteStorage } from './sqlite.js';
import type { Storage } from './types.js';

export type { SnapshotRecord, Storage, StorageKind, UpdateRecord } from './types.js';
export { PostgresStorage } from './postgres.js';
export { SqliteStorage } from './sqlite.js';

/** Picks Postgres when a database URL is configured, SQLite otherwise, and migrates it. */
export async function openStorage(
  config: Pick<RelayConfig, 'databaseUrl' | 'sqlitePath'>,
): Promise<Storage> {
  const storage = config.databaseUrl
    ? new PostgresStorage(config.databaseUrl)
    : new SqliteStorage(config.sqlitePath);
  try {
    await storage.migrate();
  } catch (error) {
    await storage.close();
    throw error;
  }
  return storage;
}
