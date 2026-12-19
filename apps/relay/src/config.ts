import { randomBytes } from 'node:crypto';

export interface RelayConfig {
  host: string;
  port: number;
  /** When set, updates are stored in Postgres; otherwise in a local SQLite file. */
  databaseUrl: string | undefined;
  /** SQLite file path, used when no database URL is configured. */
  sqlitePath: string;
  /** HMAC secret for room tokens. */
  tokenSecret: string;
  /** False when no secret was configured and a random one was created for this process. */
  tokenSecretConfigured: boolean;
  tokenTtlSeconds: number;
  /** Browser origins allowed to open rooms and request tokens; `*` allows any. */
  allowedOrigins: string[];
  /**
   * Whether `POST /token` hands out tokens to any allowed browser origin. Meant for local
   * development and the demo stack only; a real deployment issues tokens after authenticating
   * users. Defaults to on outside production (`NODE_ENV=production`).
   */
  demoTokens: boolean;
}

/** Origins of the Vite dev server, Vite preview and the Compose web container. */
export const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
];

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const port = Number(env.PORT ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`Invalid PORT: ${env.PORT}`);
  }
  const tokenTtlSeconds = Number(env.TOKEN_TTL_SECONDS ?? 3600);
  if (!Number.isInteger(tokenTtlSeconds) || tokenTtlSeconds < 1) {
    throw new Error(`Invalid TOKEN_TTL_SECONDS: ${env.TOKEN_TTL_SECONDS}`);
  }
  const secret = env.RELAY_TOKEN_SECRET || undefined;
  if (secret !== undefined && secret.length < 32) {
    throw new Error('RELAY_TOKEN_SECRET must be at least 32 characters');
  }
  const demoTokens = parseFlag(env.DEMO_TOKENS, env.NODE_ENV !== 'production', 'DEMO_TOKENS');
  const origins = env.ALLOWED_ORIGINS?.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  return {
    host: env.HOST ?? '0.0.0.0',
    port,
    databaseUrl: env.DATABASE_URL || undefined,
    sqlitePath: env.SQLITE_PATH ?? '.data/mergeline.db',
    tokenSecret: secret ?? randomBytes(32).toString('base64url'),
    tokenSecretConfigured: secret !== undefined,
    tokenTtlSeconds,
    allowedOrigins: origins && origins.length > 0 ? origins : DEFAULT_ALLOWED_ORIGINS,
    demoTokens,
  };
}

function parseFlag(value: string | undefined, fallback: boolean, name: string): boolean {
  if (value === undefined || value === '') return fallback;
  if (['1', 'true', 'yes', 'on'].includes(value.toLowerCase())) return true;
  if (['0', 'false', 'no', 'off'].includes(value.toLowerCase())) return false;
  throw new Error(`Invalid ${name}: ${value}`);
}
