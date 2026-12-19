import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createRelayServer, type RelayServer } from './server.js';
import { SqliteStorage } from './storage/index.js';

describe('relay server', () => {
  let server: RelayServer;
  let storage: SqliteStorage;
  let base: string;

  beforeEach(async () => {
    storage = new SqliteStorage(':memory:');
    await storage.migrate();
    server = createRelayServer({ storage });
    const port = await server.listen(0, '127.0.0.1');
    base = `127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await server.close();
    await storage.close();
  });

  it('reports health with the storage backend', async () => {
    const res = await fetch(`http://${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok', storage: 'sqlite' });
  });

  it('returns 404 for unknown paths', async () => {
    const res = await fetch(`http://${base}/nope`);
    expect(res.status).toBe(404);
  });

  it('acknowledges a join and forwards frames to other room members', async () => {
    const alice = await connect('/rooms/demo');
    expect(await alice.next()).toEqual({ type: 'joined', room: 'demo', peers: 0 });
    const bob = await connect('/rooms/demo');
    expect(await bob.next()).toEqual({ type: 'joined', room: 'demo', peers: 1 });
    const carol = await connect('/rooms/other');
    await carol.next();

    alice.ws.send(JSON.stringify({ hello: 'bob' }));
    expect(await bob.next()).toEqual({ hello: 'bob' });

    carol.ws.send(JSON.stringify({ hello: 'nobody' }));
    bob.ws.send(JSON.stringify({ hello: 'alice' }));
    expect(await alice.next()).toEqual({ hello: 'alice' });

    for (const client of [alice, bob, carol]) client.ws.close();
  });

  it('rejects upgrades outside /rooms', async () => {
    const ws = new WebSocket(`ws://${base}/elsewhere`);
    const [error] = (await once(ws, 'error')) as [Error];
    expect(error.message).toMatch(/404/);
  });

  async function connect(path: string) {
    const ws = new WebSocket(`ws://${base}${path}`);
    const queue: unknown[] = [];
    const waiters: Array<(value: unknown) => void> = [];
    ws.on('message', (data) => {
      const value: unknown = JSON.parse(String(data));
      const waiter = waiters.shift();
      if (waiter) waiter(value);
      else queue.push(value);
    });
    await once(ws, 'open');
    return {
      ws,
      next: () =>
        queue.length > 0
          ? Promise.resolve(queue.shift())
          : new Promise<unknown>((resolve) => waiters.push(resolve)),
    };
  }
});
