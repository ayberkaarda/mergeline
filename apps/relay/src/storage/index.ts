import type { RelayConfig } from '../config.js';
import { PostgresStorage } from './postgres.js';
import { SqliteStorage } from './sqlite.js';
import type { Storage } from './types.js';

export type {
  KeyRotationRecord,
  RoomKeyRecord,
  ReadUpdatesOptions,
  SnapshotRecord,
  Storage,
  StorageKind,
  UpdatePage,
  UpdateRecord,
} from './types.js';
export { PostgresStorage } from './postgres.js';
export { SqliteStorage } from './sqlite.js';

/**
 * Picks Postgres when a database URL is configured, SQLite otherwise, migrates it, and claims it
 * for this process (one relay per database, see ADR 0003).
 */
export async function openStorage(
  config: Pick<RelayConfig, 'databaseUrl' | 'sqlitePath'>,
  onOwnershipLost: (error: Error) => void = () => undefined,
): Promise<Storage> {
  const postgres = config.databaseUrl
    ? new PostgresStorage(config.databaseUrl, { onIdleError: logIdleError })
    : undefined;
  const storage = postgres ?? new SqliteStorage(config.sqlitePath);
  try {
    await postgres?.claimSingleWriter(onOwnershipLost);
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
