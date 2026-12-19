import { loadConfig } from './config.js';
import { createRelayServer } from './server.js';
import { openStorage } from './storage/index.js';

const config = loadConfig();
// Losing the database lock means another relay may now own the data: stop serving at once and
// let the supervisor (Compose `restart: on-failure`) start a fresh instance.
const storage = await openStorage(config, (error) => {
  log('warn', 'lost exclusive ownership of the database; exiting', { error: error.message });
  process.exit(1);
});
const server = createRelayServer({
  storage,
  tokenSecret: config.tokenSecret,
  tokenTtlSeconds: config.tokenTtlSeconds,
  allowedOrigins: config.allowedOrigins,
  demoTokens: config.demoTokens,
  logger: (level, msg, fields) => log(level, msg, { ...fields }),
});
const port = await server.listen(config.port, config.host);

if (!config.tokenSecretConfigured) {
  log('warn', 'RELAY_TOKEN_SECRET is not set; using a random secret for this process', {});
}
log('info', 'relay listening', {
  host: config.host,
  port,
  storage: storage.kind,
  allowedOrigins: config.allowedOrigins,
  demoTokens: config.demoTokens,
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log('info', 'relay shutting down', { signal });
  await server.close();
  await storage.close();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

function log(level: 'info' | 'warn', msg: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields }));
}
