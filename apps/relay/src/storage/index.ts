import type { RelayConfig } from '../config.js';
import { PostgresStorage } from './postgres.js';
import { SqliteStorage } from './sqlite.js';
import type { Storage } from './types.js';

export type {
  ReadUpdatesOptions,
  SnapshotRecord,
  Storage,
  StorageKind,
  UpdatePage,
  UpdateRecord,
} from './types.js';
export { PostgresStorage } from './postgres.js';
export { SqliteStorage } from './sqlite.js';

/** Picks Postgres when a database URL is configured, SQLite otherwise, and migrates it. */
export async function openStorage(
  config: Pick<RelayConfig, 'databaseUrl' | 'sqlitePath'>,
): Promise<Storage> {
  const storage = config.databaseUrl
    ? new PostgresStorage(config.databaseUrl, { onIdleError: logIdleError })
    : new SqliteStorage(config.sqlitePath);
  try {
    await storage.migrate();
  } catch (error) {
    await storage.close();
    throw error;
  }
  return storage;
}

function logIdleError(error: Error): void {
  console.error(
    JSON.stringify({
      time: new Date().toISOString(),
      level: 'warn',
      msg: 'postgres idle client error',
      error: error.message,
    }),
  );
}
