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
}

/**
 * HTTP + WebSocket relay. Clients connect to `/rooms/:roomId`; every frame a client sends is
 * forwarded to the other members of the same room. The sync protocol replaces this echo later.
 */
export function createRelayServer({ storage }: RelayServerOptions): RelayServer {
  const rooms = new Map<string, Set<WebSocket>>();
  const http = createServer((req, res) => void handleHttp(req, res));
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://relay').pathname;
    if (req.method === 'GET' && path === '/healthz') {
      try {
        await storage.ping();
        sendJson(res, 200, { status: 'ok', storage: storage.kind, rooms: rooms.size });
      } catch {
        sendJson(res, 503, { status: 'unavailable', storage: storage.kind });
      }
      return;
    }
    sendJson(res, 404, { error: 'not_found' });
  }

  http.on('upgrade', (req, socket, head) => {
    const match = ROOM_PATH.exec(new URL(req.url ?? '/', 'http://relay').pathname);
    const roomId = match?.[1];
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

    ws.on('message', (data: RawData, isBinary: boolean) => {
      for (const peer of members) {
        if (peer !== ws && peer.readyState === WebSocket.OPEN) {
          peer.send(data, { binary: isBinary });
        }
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

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
