import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { metrics, trace, type Meter, type Tracer } from '@opentelemetry/api';
import { RoomHost, type HostLogger, type RoomHostOptions } from '@mergeline/sync/server';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { DOC_ID_PATTERN, isOriginAllowed, issueRoomToken, verifyRoomToken } from './auth.js';
import { createRelayInstrumentation } from './instrumentation.js';
import type { Storage } from './storage/index.js';

const ROOM_PATH = /^\/rooms\/([^/]+)$/;
const MAX_TOKEN_REQUEST_BYTES = 4 * 1024;

export interface RelayServer {
  /** Starts listening and resolves with the bound port. */
  listen(port: number, host?: string): Promise<number>;
  close(): Promise<void>;
}

export type RoomTuning = Partial<
  Pick<RoomHostOptions, 'helloTimeoutMs' | 'idleRoomMs' | 'compactAfterUpdates'>
>;

export interface RelayServerOptions {
  storage: Storage;
  /** HMAC secret for room tokens. */
  tokenSecret: string;
  tokenTtlSeconds?: number;
  /**
   * Serve `POST /token` to any allowed browser origin (development and demo only). When off,
   * the endpoint answers 404 and tokens must come from elsewhere.
   */
  demoTokens?: boolean;
  /** Browser origins allowed to open rooms and request tokens; `*` allows any. */
  allowedOrigins?: readonly string[];
  /** Largest accepted WebSocket frame, in bytes. Larger messages arrive as protocol chunks. */
  maxPayloadBytes?: number;
  /** Largest protocol message after reassembling chunks, in bytes. */
  maxMessageBytes?: number;
  /**
   * Outbound bytes a peer may have queued before it is considered too slow and disconnected.
   * Bounds relay memory when a receiver stops reading.
   */
  maxBufferedBytes?: number;
  rooms?: RoomTuning;
  logger?: HostLogger;
  /** Meter for the relay metrics; defaults to the global OpenTelemetry meter (a no-op if unset). */
  meter?: Meter;
  /** Tracer for the relay spans; defaults to the global OpenTelemetry tracer. */
  tracer?: Tracer;
}

/**
 * HTTP + WebSocket relay.
 *
 * - `GET /healthz` reports liveness and storage health.
 * - `POST /token` issues a room token for `{ "docId": "..." }` (demo-grade: anyone on an allowed
 *   origin gets one).
 * - `WS /rooms/:docId` speaks the binary sync protocol (docs/protocol.md) through a
 *   {@link RoomHost}; the room token travels in the Hello message, not in the URL.
 */
export function createRelayServer({
  storage,
  tokenSecret,
  tokenTtlSeconds = 3600,
  demoTokens = false,
  allowedOrigins = [],
  maxPayloadBytes = 1024 * 1024,
  maxMessageBytes = 32 * 1024 * 1024,
  maxBufferedBytes = 8 * 1024 * 1024,
  rooms = {},
  logger = () => undefined,
  meter = metrics.getMeter('mergeline-relay'),
  tracer = trace.getTracer('mergeline-relay'),
}: RelayServerOptions): RelayServer {
  const instrumentation = createRelayInstrumentation({
    meter,
    tracer,
    rooms: () => host.roomCount,
    clients: () => wss.clients.size,
  });
  const host = new RoomHost({
    log: storage,
    authorize: (docId, token) => {
      const expiresAt = verifyRoomToken(tokenSecret, token, docId);
      return expiresAt === undefined ? false : { expiresAt };
    },
    // Leave room for the chunk header so every frame we send fits the client's limit too.
    maxFrameBytes: Math.min(256 * 1024, maxPayloadBytes),
    maxMessageBytes,
    logger,
    observer: instrumentation.observer,
    ...rooms,
  });
  const http = createServer((req, res) => {
    // A failing handler must never become an unhandled rejection that stops the process.
    handleHttp(req, res).catch((error: unknown) => {
      logger('warn', 'http handler failed', { error: String(error) });
      if (!res.headersSent) sendJson(res, 500, { error: 'internal' });
      else res.destroy();
    });
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: maxPayloadBytes });

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = requestPath(req);
    if (path === undefined) {
      sendJson(res, 400, { error: 'bad_request' });
      return;
    }
    if (req.method === 'GET' && path === '/healthz') {
      try {
        await storage.ping();
        sendJson(res, 200, {
          status: 'ok',
          storage: storage.kind,
          rooms: host.roomCount,
          clients: wss.clients.size,
        });
      } catch {
        sendJson(res, 503, { status: 'unavailable', storage: storage.kind });
      }
      return;
    }
    if (path === '/token' && demoTokens) {
      await handleToken(req, res);
      return;
    }
    sendJson(res, 404, { error: 'not_found' });
  }

  async function handleToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = req.headers.origin;
    // Demo issuance serves browsers on allowed origins only; a request without an Origin
    // header (curl, scripts) gets nothing.
    if (origin === undefined || !isOriginAllowed(origin, allowedOrigins)) {
      sendJson(res, 403, { error: 'origin_not_allowed' });
      return;
    }
    const cors: Record<string, string> = origin
      ? { 'access-control-allow-origin': origin, vary: 'Origin' }
      : {};
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...cors,
        'access-control-allow-methods': 'POST',
        'access-control-allow-headers': 'content-type',
        'access-control-max-age': '600',
      });
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method_not_allowed' }, cors);
      return;
    }
    const raw = await readBody(req, MAX_TOKEN_REQUEST_BYTES);
    if (raw === undefined) {
      // Stop reading an oversized body: answer and drop the connection.
      res.shouldKeepAlive = false;
      sendJson(res, 413, { error: 'too_large' }, cors);
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      sendJson(res, 400, { error: 'bad_request' }, cors);
      return;
    }
    const docId = (body as { docId?: unknown } | null)?.docId;
    if (typeof docId !== 'string' || !DOC_ID_PATTERN.test(docId)) {
      sendJson(res, 400, { error: 'invalid_doc_id' }, cors);
      return;
    }
    sendJson(res, 200, issueRoomToken(tokenSecret, docId, tokenTtlSeconds), cors);
  }

  http.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const path = requestPath(req);
    if (path === undefined) {
      instrumentation.rejected('bad_request');
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const docId = ROOM_PATH.exec(path)?.[1];
    if (!docId || !DOC_ID_PATTERN.test(docId)) {
      instrumentation.rejected('unknown_room_path');
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    if (!isOriginAllowed(req.headers.origin, allowedOrigins)) {
      instrumentation.rejected('origin_not_allowed');
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => attach(docId, ws));
  });

  function attach(docId: string, ws: WebSocket): void {
    const peer = host.accept(
      docId,
      {
        send(frame) {
          if (ws.readyState !== WebSocket.OPEN) return false;
          if (ws.bufferedAmount > maxBufferedBytes) {
            instrumentation.rejected('slow_consumer');
            ws.terminate();
            return false;
          }
          instrumentation.frameOut(frame.length);
          ws.send(frame);
          return true;
        },
        close(code, reason) {
          ws.close(code, reason);
        },
        bufferedAmount: () => ws.bufferedAmount,
        pause: () => ws.pause(),
        resume: () => ws.resume(),
      },
      randomUUID(),
    );

    // Protocol violations (oversized or malformed frames) and socket failures surface here. ws
    // already closes the connection itself (with 1009, 1007, ...); the listener only keeps the
    // error from becoming an uncaught exception that would take the whole relay down.
    ws.on('error', () => instrumentation.rejected('socket_error'));
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (!isBinary) {
        instrumentation.rejected('text_frame');
        ws.close(1003, 'binary frames only');
        return;
      }
      const bytes = toBytes(data);
      instrumentation.frameIn(bytes.length);
      peer.receive(bytes);
    });
    ws.on('close', () => peer.closed());
  }

  return {
    listen(port, hostname) {
      return new Promise((resolve, reject) => {
        http.once('error', reject);
        http.listen(port, hostname, () => {
          http.off('error', reject);
          resolve((http.address() as AddressInfo).port);
        });
      });
    },
    async close() {
      await host.close();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve, reject) => {
        wss.close();
        http.close((error) => (error ? reject(error) : resolve()));
        http.closeAllConnections();
      });
    },
  };
}

function toBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return Buffer.concat(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return data;
}

/** Reads a request body as text, or resolves `undefined` once it exceeds `limit` bytes. */
function readBody(req: IncomingMessage, limit: number): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        req.off('data', onData);
        req.pause();
        resolve(undefined);
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
    req.on('aborted', () => reject(new Error('request aborted')));
  });
}

/** Returns the request's path, or `undefined` when the request target is not a valid URL. */
function requestPath(req: IncomingMessage): string | undefined {
  try {
    return new URL(req.url ?? '/', 'http://relay').pathname;
  } catch {
    return undefined;
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(JSON.stringify(body));
}
