import { loadConfig } from './config.js';
import { createRelayServer } from './server.js';
import { openStorage } from './storage/index.js';

const config = loadConfig();
const storage = await openStorage(config);
const server = createRelayServer({ storage });
const port = await server.listen(config.port, config.host);

log('relay listening', { host: config.host, port, storage: storage.kind });

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log('relay shutting down', { signal });
  await server.close();
  await storage.close();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

function log(msg: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ time: new Date().toISOString(), level: 'info', msg, ...fields }));
}
