/** Why a transport closed. Codes follow WebSocket close codes (1006 = abnormal closure). */
export interface CloseInfo {
  code: number;
  reason: string;
}

/** Callbacks a transport reports to. Exactly one `onClose` ends every transport. */
export interface TransportHandlers {
  onOpen(): void;
  onMessage(data: Uint8Array): void;
  onClose(info: CloseInfo): void;
}

/** A reliable, ordered, message-oriented connection to the relay (or a simulation of one). */
export interface Transport {
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
}

/**
 * Opens a new connection. The provider calls it once per connection attempt, so implementations
 * must not reuse transports.
 */
export type TransportFactory = (handlers: TransportHandlers) => Transport;

/** The subset of the WebSocket API this module uses; browsers and Node 22 provide it. */
export interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketConstructor = new (url: string) => WebSocketLike;

const OPEN = 1;

export interface WebSocketTransportOptions {
  /** Defaults to the global `WebSocket`. */
  WebSocket?: WebSocketConstructor;
}

/**
 * Transport over a real WebSocket. `url` is the room URL, e.g. `wss://host/rooms/<docId>`.
 * Text frames are ignored; the protocol is binary only.
 */
export function webSocketTransport(
  url: string,
  options: WebSocketTransportOptions = {},
): TransportFactory {
  return (handlers) => {
    const Impl =
      options.WebSocket ?? (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket;
    if (!Impl) throw new Error('No WebSocket implementation available');
    const socket = new Impl(url);
    socket.binaryType = 'arraybuffer';
    let closed = false;
    const finish = (info: CloseInfo) => {
      if (closed) return;
      closed = true;
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      handlers.onClose(info);
    };
    socket.onopen = () => handlers.onOpen();
    socket.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) handlers.onMessage(new Uint8Array(event.data));
    };
    socket.onclose = (event) => finish({ code: event.code, reason: event.reason });
    // An error is always followed by close in browsers; Node's client may not, so close here.
    // `finish` detaches the handlers first: closing a socket that is still connecting can
    // dispatch another error synchronously.
    socket.onerror = () => {
      finish({ code: 1006, reason: 'error' });
      closeQuietly(socket);
    };
    return {
      send(data) {
        if (socket.readyState === OPEN) socket.send(data);
      },
      close(code = 1000, reason = '') {
        finish({ code, reason });
        closeQuietly(socket, code, reason);
      },
    };
  };
}

function closeQuietly(socket: WebSocketLike, code?: number, reason?: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // Browsers only accept 1000 and 3000-4999 from applications; fall back to a plain close.
    try {
      socket.close();
    } catch {
      // Already closed.
    }
  }
}
