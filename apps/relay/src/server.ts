import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { Storage } from './storage/index.js';

const ROOM_PATH = /^\/rooms\/([A-Za-z0-9_-]{1,128})$/;

export interface RelayServer {
  /** Starts listening and resolves with the bound port. */
  listen(port: number, host?: string): Promise<number>;
  close(): Promise<void>;
}

export interface RelayServerOptions {
  storage: Storage;
  /** Largest accepted WebSocket message, in bytes. */
  maxPayloadBytes?: number;
  /**
   * Outbound bytes a peer may have queued before it is considered too slow and disconnected.
   * Bounds relay memory when a receiver stops reading.
   */
  maxBufferedBytes?: number;
}

/**
 * HTTP + WebSocket relay. Clients connect to `/rooms/:roomId`; every frame a client sends is
 * forwarded to the other members of the same room. The sync protocol replaces this echo later.
 */
export function createRelayServer({
  storage,
  maxPayloadBytes = 1024 * 1024,
  maxBufferedBytes = 8 * 1024 * 1024,
}: RelayServerOptions): RelayServer {
  const rooms = new Map<string, Set<WebSocket>>();
  const http = createServer((req, res) => void handleHttp(req, res));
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
          rooms: rooms.size,
          clients: wss.clients.size,
        });
      } catch {
        sendJson(res, 503, { status: 'unavailable', storage: storage.kind });
      }
      return;
    }
    sendJson(res, 404, { error: 'not_found' });
  }

  http.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const path = requestPath(req);
    if (path === undefined) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }
    const roomId = ROOM_PATH.exec(path)?.[1];
    if (!roomId) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => joinRoom(roomId, ws));
  });

  function joinRoom(roomId: string, ws: WebSocket): void {
    let members = rooms.get(roomId);
    if (!members) {
      members = new Set();
      rooms.set(roomId, members);
    }
    members.add(ws);
    ws.send(JSON.stringify({ type: 'joined', room: roomId, peers: members.size - 1 }));

    // Protocol violations (oversized or malformed frames) and socket failures surface here. ws
    // already closes the connection itself (with 1009, 1007, ...); the listener only keeps the
    // error from becoming an uncaught exception that would take the whole relay down.
    ws.on('error', () => undefined);

    ws.on('message', (data: RawData, isBinary: boolean) => {
      for (const peer of members) {
        if (peer === ws || peer.readyState !== WebSocket.OPEN) continue;
        if (peer.bufferedAmount > maxBufferedBytes) {
          peer.terminate();
          continue;
        }
        peer.send(data, { binary: isBinary });
      }
    });
    ws.on('close', () => {
      members.delete(ws);
      if (members.size === 0) rooms.delete(roomId);
    });
  }

  return {
    listen(port, host) {
      return new Promise((resolve, reject) => {
        http.once('error', reject);
        http.listen(port, host, () => {
          http.off('error', reject);
          resolve((http.address() as AddressInfo).port);
        });
      });
    },
    close() {
      for (const client of wss.clients) client.terminate();
      return new Promise((resolve, reject) => {
        wss.close();
        http.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

/** Returns the request's path, or `undefined` when the request target is not a valid URL. */
function requestPath(req: IncomingMessage): string | undefined {
  try {
    return new URL(req.url ?? '/', 'http://relay').pathname;
  } catch {
    return undefined;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
