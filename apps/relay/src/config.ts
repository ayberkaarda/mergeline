export interface RelayConfig {
  host: string;
  port: number;
  /** When set, updates are stored in Postgres; otherwise in a local SQLite file. */
  databaseUrl: string | undefined;
  /** SQLite file path, used when no database URL is configured. */
  sqlitePath: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const port = Number(env.PORT ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`Invalid PORT: ${env.PORT}`);
  }
  return {
    host: env.HOST ?? '0.0.0.0',
    port,
    databaseUrl: env.DATABASE_URL || undefined,
    sqlitePath: env.SQLITE_PATH ?? '.data/mergeline.db',
  };
}
