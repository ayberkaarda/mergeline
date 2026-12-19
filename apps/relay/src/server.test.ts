import { once } from 'node:events';
import { connect as connectTcp } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createRelayServer, type RelayServer } from './server.js';
import { SqliteStorage } from './storage/index.js';

const MAX_PAYLOAD = 64 * 1024;
const MAX_BUFFERED = 256 * 1024;

describe('relay server', () => {
  let server: RelayServer;
  let storage: SqliteStorage;
  let base: string;
  let port: number;

  beforeEach(async () => {
    storage = new SqliteStorage(':memory:');
    await storage.migrate();
    server = createRelayServer({
      storage,
      maxPayloadBytes: MAX_PAYLOAD,
      maxBufferedBytes: MAX_BUFFERED,
    });
    port = await server.listen(0, '127.0.0.1');
    base = `127.0.0.1:${port}`;
  });

  afterEach(async () => {
    await server.close();
    await storage.close();
  });

  it('reports health with the storage backend', async () => {
    const res = await fetch(`http://${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok', storage: 'sqlite', clients: 0 });
  });

  it('returns 404 for unknown paths', async () => {
    const res = await fetch(`http://${base}/nope`);
    expect(res.status).toBe(404);
  });

  it('answers 400 to request targets that are not valid URLs', async () => {
    expect(await rawRequest('GET // HTTP/1.1\r\nHost: relay\r\nConnection: close\r\n\r\n')).toMatch(
      /^HTTP\/1\.1 400/,
    );
    const upgrade =
      'GET // HTTP/1.1\r\nHost: relay\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
      'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n';
    expect(await rawRequest(upgrade)).toMatch(/^HTTP\/1\.1 400/);
    await expectHealthy();
  });

  it('acknowledges a join and forwards frames to other room members', async () => {
    const alice = await join('/rooms/demo');
    expect(await alice.next()).toEqual({ type: 'joined', room: 'demo', peers: 0 });
    const bob = await join('/rooms/demo');
    expect(await bob.next()).toEqual({ type: 'joined', room: 'demo', peers: 1 });
    const carol = await join('/rooms/other');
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

  it('closes a connection that sends an oversized frame and keeps serving others', async () => {
    const alice = await join('/rooms/limits');
    const bob = await join('/rooms/limits');
    await alice.next();
    await bob.next();

    alice.ws.send(new Uint8Array(MAX_PAYLOAD + 1));
    const [code] = (await once(alice.ws, 'close')) as [number];
    expect(code).toBe(1009);

    await expectHealthy();
    const carol = await join('/rooms/limits');
    await carol.next();
    carol.ws.send(JSON.stringify({ still: 'alive' }));
    expect(await bob.next()).toEqual({ still: 'alive' });
    bob.ws.close();
    carol.ws.close();
  });

  it('closes a connection that sends invalid UTF-8 text', async () => {
    const alice = await join('/rooms/utf8');
    await alice.next();
    alice.ws.send(Buffer.from([0xc3, 0x28]), { binary: false });
    const [code] = (await once(alice.ws, 'close')) as [number];
    expect(code).toBe(1007);
    await expectHealthy();
  });

  it('disconnects a peer that stops reading instead of buffering without bound', async () => {
    // A raw TCP client that completes the handshake and then never reads.
    const stalled = connectTcp(port, '127.0.0.1');
    stalled.write(
      'GET /rooms/slow HTTP/1.1\r\nHost: relay\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
        'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    );
    stalled.on('error', () => undefined);
    await once(stalled, 'data');
    stalled.pause();

    const sender = await join('/rooms/slow');
    await sender.next();
    expect(await clients()).toBe(2);

    const chunk = new Uint8Array(MAX_PAYLOAD - 1024);
    for (let i = 0; i < 2_000 && (await clients()) === 2; i++) {
      for (let j = 0; j < 20; j++) sender.ws.send(chunk);
      await delay(5);
    }

    expect(await clients()).toBe(1);
    sender.ws.close();
    stalled.destroy();
  });

  async function expectHealthy() {
    const res = await fetch(`http://${base}/healthz`);
    expect(res.status).toBe(200);
  }

  async function clients(): Promise<number> {
    const res = await fetch(`http://${base}/healthz`);
    return ((await res.json()) as { clients: number }).clients;
  }

  async function rawRequest(request: string): Promise<string> {
    const socket = connectTcp(port, '127.0.0.1');
    socket.write(request);
    let response = '';
    socket.on('data', (chunk) => (response += String(chunk)));
    await once(socket, 'close');
    return response;
  }

  async function join(path: string) {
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
