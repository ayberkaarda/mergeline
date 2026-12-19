import { once } from 'node:events';
import { connect as connectTcp } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import {
  decodeMessage,
  encodeMessage,
  ErrorCode,
  MessageType,
  type HelloMessage,
  type Message,
} from '@mergeline/sync/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { issueRoomToken } from './auth.js';
import { createRelayServer, type RelayServer } from './server.js';
import { SqliteStorage } from './storage/index.js';

const MAX_PAYLOAD = 64 * 1024;
const MAX_BUFFERED = 256 * 1024;
const SECRET = 'test-secret-'.padEnd(40, 'x');
const ALLOWED = 'http://app.test';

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
      tokenSecret: SECRET,
      allowedOrigins: [ALLOWED],
      demoTokens: true,
      maxPayloadBytes: MAX_PAYLOAD,
      maxBufferedBytes: MAX_BUFFERED,
      rooms: { helloTimeoutMs: 300 },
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

  describe('token endpoint', () => {
    it('issues a token for an allowed origin with CORS headers', async () => {
      const res = await postToken({ docId: 'doc-1' }, ALLOWED);
      expect(res.status).toBe(200);
      expect(res.headers.get('access-control-allow-origin')).toBe(ALLOWED);
      const body = (await res.json()) as { token: string; expiresAt: number };
      expect(body.token).toMatch(/^[\w-]+\.[\w-]+$/);
      expect(body.expiresAt).toBeGreaterThan(Date.now());
    });

    it('answers preflight requests', async () => {
      const res = await fetch(`http://${base}/token`, {
        method: 'OPTIONS',
        headers: { origin: ALLOWED },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get('access-control-allow-methods')).toBe('POST');
    });

    it('rejects other origins, bad bodies and invalid document ids', async () => {
      expect((await postToken({ docId: 'doc-1' }, 'http://evil.test')).status).toBe(403);
      expect((await postToken({ docId: 'doc-1' })).status).toBe(403);
      expect((await postToken({ docId: '../x' }, ALLOWED)).status).toBe(400);
      expect((await postToken('not json', ALLOWED)).status).toBe(400);
      expect((await postToken({ docId: 'x'.repeat(10_000) }, ALLOWED)).status).toBe(413);
      expect((await fetch(`http://${base}/token`, { headers: { origin: ALLOWED } })).status).toBe(
        405,
      );
    });

    it('is not served when demo issuance is off', async () => {
      const locked = createRelayServer({ storage, tokenSecret: SECRET, allowedOrigins: [ALLOWED] });
      const lockedPort = await locked.listen(0, '127.0.0.1');
      const res = await fetch(`http://127.0.0.1:${lockedPort}/token`, {
        method: 'POST',
        headers: { origin: ALLOWED },
        body: JSON.stringify({ docId: 'doc-1' }),
      });
      expect(res.status).toBe(404);
      await locked.close();
    });

    it('survives a client that aborts mid-request', async () => {
      const socket = connectTcp(port, '127.0.0.1');
      socket.write(
        'POST /token HTTP/1.1\r\nHost: relay\r\nOrigin: http://app.test\r\n' +
          'Content-Type: application/json\r\nContent-Length: 100\r\n\r\n{"doc',
      );
      await delay(20);
      socket.destroy();
      await delay(20);
      await expectHealthy();
    });
  });

  describe('rooms', () => {
    it('rejects upgrades outside /rooms and invalid room ids', async () => {
      for (const path of ['/elsewhere', '/rooms/bad%20id', '/rooms/']) {
        const ws = new WebSocket(`ws://${base}${path}`);
        const [error] = (await once(ws, 'error')) as [Error];
        expect(error.message).toMatch(/404/);
      }
    });

    it('rejects upgrades from origins that are not allowed', async () => {
      const ws = new WebSocket(`ws://${base}/rooms/doc`, { origin: 'http://evil.test' });
      const [error] = (await once(ws, 'error')) as [Error];
      expect(error.message).toMatch(/403/);
      const ok = await client('/rooms/doc', ALLOWED);
      ok.ws.close();
    });

    it('performs the state-vector handshake and broadcasts acknowledged updates', async () => {
      const alice = await client('/rooms/demo');
      alice.send(hello('demo'));
      const diff = await alice.next();
      expect(diff.type).toBe(MessageType.Diff);

      const doc = new Y.Doc();
      doc.getText('t').insert(0, 'hi');
      const bob = await client('/rooms/demo');
      bob.send(hello('demo'));
      await bob.next();

      alice.send({ type: MessageType.Update, ref: 7, update: Y.encodeStateAsUpdate(doc) });
      expect(await alice.next()).toEqual({ type: MessageType.Ack, ref: 7 });
      const forwarded = await bob.next();
      expect(forwarded).toMatchObject({ type: MessageType.Update, ref: 1 });
      expect(await storage.lastSeq('demo')).toBe(1);

      // A late joiner with an empty document gets everything in its Diff.
      const carol = await client('/rooms/demo');
      carol.send(hello('demo'));
      const carolDiff = await carol.next();
      const replica = new Y.Doc();
      if (carolDiff.type !== MessageType.Diff) throw new Error('expected Diff');
      Y.applyUpdate(replica, carolDiff.update);
      expect(replica.getText('t').toString()).toBe('hi');

      // Resending what the relay already has is acknowledged without growing the log.
      alice.send({ type: MessageType.Update, ref: 8, update: Y.encodeStateAsUpdate(doc) });
      expect(await alice.next()).toEqual({ type: MessageType.Ack, ref: 8 });
      expect(await storage.lastSeq('demo')).toBe(1);
      for (const c of [alice, bob, carol]) c.ws.close();
    });

    it('rejects a Hello with a bad or foreign token', async () => {
      const intruder = await client('/rooms/private');
      intruder.send({
        type: MessageType.Hello,
        docId: 'private',
        token: 'nope',
        stateVector: sv(),
      });
      expect(await intruder.next()).toMatchObject({
        type: MessageType.Error,
        code: ErrorCode.Unauthorized,
      });
      expect(await intruder.closed()).toBe(4000 + ErrorCode.Unauthorized);

      const other = await client('/rooms/private');
      other.send({ ...hello('other'), docId: 'private' });
      expect(await other.next()).toMatchObject({ code: ErrorCode.Unauthorized });
    });

    it('rejects Updates before Hello, text frames and garbage', async () => {
      const early = await client('/rooms/strict');
      early.send({ type: MessageType.Update, ref: 1, update: Uint8Array.of(0, 0) });
      expect(await early.next()).toMatchObject({ code: ErrorCode.BadMessage });

      const text = await client('/rooms/strict');
      text.ws.send('hello');
      expect(await text.closed()).toBe(1003);

      const garbage = await client('/rooms/strict');
      garbage.ws.send(Uint8Array.of(1, 2, 255, 255));
      expect(await garbage.next()).toMatchObject({ code: ErrorCode.BadMessage });

      const version = await client('/rooms/strict');
      version.ws.send(Uint8Array.of(9, 0));
      expect(await version.next()).toMatchObject({ code: ErrorCode.UnsupportedVersion });

      const update = await client('/rooms/strict');
      update.send(hello('strict'));
      await update.next();
      update.send({ type: MessageType.Update, ref: 1, update: Uint8Array.of(5, 200, 1, 3) });
      expect(await update.next()).toMatchObject({ code: ErrorCode.BadMessage });
      expect(await storage.lastSeq('strict')).toBe(0);
      await expectHealthy();
    });

    it('closes connections that never say Hello', async () => {
      const idle = await client('/rooms/idle');
      expect(await idle.next()).toMatchObject({ code: ErrorCode.HandshakeTimeout });
      expect(await idle.closed()).toBe(4000 + ErrorCode.HandshakeTimeout);
    });

    it('closes a connection that sends an oversized frame and keeps serving others', async () => {
      const alice = await client('/rooms/limits');
      alice.ws.send(new Uint8Array(MAX_PAYLOAD + 1));
      expect(await alice.closed()).toBe(1009);
      await expectHealthy();
    });
  });

  it('disconnects a peer that stops reading instead of buffering without bound', async () => {
    // A raw TCP client that completes the handshake, says Hello and then never reads.
    const stalled = connectTcp(port, '127.0.0.1');
    stalled.write(
      'GET /rooms/slow HTTP/1.1\r\nHost: relay\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
        'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    );
    stalled.on('error', () => undefined);
    await once(stalled, 'data');
    stalled.write(maskedFrame(encodeMessage(hello('slow'))));
    await delay(50);
    stalled.pause();

    const sender = await client('/rooms/slow');
    sender.send(hello('slow'));
    await sender.next();
    expect(await clients()).toBe(2);

    const doc = new Y.Doc();
    const text = doc.getText('t');
    let last: Uint8Array = new Uint8Array();
    doc.on('update', (update: Uint8Array) => (last = update));
    for (let i = 0; i < 2_000 && (await clients()) === 2; i++) {
      for (let j = 0; j < 10; j++) {
        text.insert(0, 'x'.repeat(MAX_PAYLOAD / 2));
        sender.send({ type: MessageType.Update, ref: i * 10 + j + 1, update: last });
      }
      await delay(5);
    }

    expect(await clients()).toBe(1);
    sender.ws.close();
    stalled.destroy();
  });

  function hello(docId: string): HelloMessage {
    return {
      type: MessageType.Hello,
      docId,
      token: issueRoomToken(SECRET, docId, 60).token,
      stateVector: sv(),
    };
  }

  function sv(): Uint8Array {
    return Y.encodeStateVector(new Y.Doc());
  }

  function postToken(body: unknown, origin?: string) {
    return fetch(`http://${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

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

  async function client(path: string, origin?: string) {
    const ws = new WebSocket(`ws://${base}${path}`, origin ? { origin } : {});
    const queue: Message[] = [];
    const waiters: Array<(value: Message) => void> = [];
    ws.on('message', (data: Buffer) => {
      const message = decodeMessage(new Uint8Array(data));
      const waiter = waiters.shift();
      if (waiter) waiter(message);
      else queue.push(message);
    });
    const closed = once(ws, 'close').then(([code]) => code as number);
    await once(ws, 'open');
    return {
      ws,
      send: (message: Message) => ws.send(encodeMessage(message)),
      next: () =>
        queue.length > 0
          ? Promise.resolve(queue.shift()!)
          : new Promise<Message>((resolve) => waiters.push(resolve)),
      closed: () => closed,
    };
  }
});

/** A client-to-server WebSocket binary frame with an all-zero mask (payload unchanged). */
function maskedFrame(payload: Uint8Array): Uint8Array {
  if (payload.length >= 126) throw new RangeError('payload too long for this helper');
  return Uint8Array.of(0x82, 0x80 | payload.length, 0, 0, 0, 0, ...payload);
}
