import type { PeerHandle, PeerSocket } from './server.js';
import type { CloseInfo, Transport, TransportFactory } from './transport.js';

/** Accepts the server end of a simulated connection, e.g. `RoomHost.accept` bound to a doc. */
export type AcceptFn = (socket: PeerSocket) => PeerHandle;

export interface LinkConditions {
  /** When false, open connections are cut and new ones fail. */
  online: boolean;
  /** One-way delay added to every frame, in milliseconds. */
  latencyMs: number;
  /** Extra random delay in [0, jitterMs); frames still arrive in order. */
  jitterMs: number;
  /** Probability in [0, 1] that a frame is silently lost. */
  dropRate: number;
}

export interface LinkStats {
  framesUp: number;
  framesDown: number;
  bytesUp: number;
  bytesDown: number;
  dropped: number;
  connections: number;
}

export interface SimulatedLinkOptions extends Partial<LinkConditions> {
  accept: AcceptFn;
  /** Random source in [0, 1); injectable for reproducible runs. */
  random?: () => number;
}

const CLOSE_ABNORMAL = 1006;

interface Connection {
  /** Delivers to the client after the link delay. */
  toClient: Lane;
  /** Delivers to the server after the link delay. */
  toServer: Lane;
  cut(info: CloseInfo): void;
}

/** One direction of a connection: delivers frames in order after the configured delay. */
class Lane {
  #lastDelivery = 0;
  #timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(readonly link: SimulatedLink) {}

  push(deliver: () => void): void {
    const { latencyMs, jitterMs } = this.link.conditions;
    if (latencyMs <= 0 && jitterMs <= 0 && this.#timers.size === 0) {
      queueMicrotask(deliver);
      return;
    }
    const jitter = jitterMs > 0 ? this.link.random() * jitterMs : 0;
    const at = Math.max(Date.now() + latencyMs + jitter, this.#lastDelivery);
    this.#lastDelivery = at;
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      deliver();
    }, at - Date.now());
    this.#timers.add(timer);
  }

  clear(): void {
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
  }
}

/**
 * An in-memory "network cable" between sync providers and a {@link RoomHost}, with a switch,
 * latency, jitter and packet loss. Each provider gets its own link so the lab can cut one client
 * while the others stay connected.
 */
export class SimulatedLink {
  readonly conditions: LinkConditions;
  readonly stats: LinkStats = {
    framesUp: 0,
    framesDown: 0,
    bytesUp: 0,
    bytesDown: 0,
    dropped: 0,
    connections: 0,
  };
  readonly random: () => number;
  readonly #accept: AcceptFn;
  readonly #connections = new Set<Connection>();

  constructor({ accept, random = Math.random, ...conditions }: SimulatedLinkOptions) {
    this.#accept = accept;
    this.random = random;
    this.conditions = { online: true, latencyMs: 0, jitterMs: 0, dropRate: 0, ...conditions };
  }

  /** Connects or cuts the cable. Cutting closes every open connection on both ends. */
  setOnline(online: boolean): void {
    this.conditions.online = online;
    if (!online) {
      for (const connection of [...this.#connections]) {
        connection.cut({ code: CLOSE_ABNORMAL, reason: 'network cut' });
      }
    }
  }

  set(conditions: Partial<Omit<LinkConditions, 'online'>>): void {
    Object.assign(this.conditions, conditions);
  }

  /** The transport factory to hand to a {@link SyncProvider}. */
  readonly transport: TransportFactory = (handlers) => {
    let open = false;
    let closed = false;
    let server: PeerHandle | undefined;

    const finish = (info: CloseInfo, notifyServer: boolean) => {
      if (closed) return;
      closed = true;
      this.#connections.delete(connection);
      connection.toClient.clear();
      connection.toServer.clear();
      if (notifyServer) server?.closed();
      queueMicrotask(() => handlers.onClose(info));
    };

    const connection: Connection = {
      toClient: new Lane(this),
      toServer: new Lane(this),
      cut: (info) => finish(info, true),
    };

    if (!this.conditions.online) {
      closed = true;
      queueMicrotask(() => handlers.onClose({ code: CLOSE_ABNORMAL, reason: 'network down' }));
      return { send: () => undefined, close: () => undefined };
    }

    this.#connections.add(connection);
    this.stats.connections++;
    connection.toServer.push(() => {
      if (closed) return;
      server = this.#accept({
        send: (frame) => {
          if (closed) return;
          if (this.#lost()) return;
          this.stats.framesDown++;
          this.stats.bytesDown += frame.length;
          const copy = frame.slice();
          connection.toClient.push(() => !closed && handlers.onMessage(copy));
        },
        // The server hung up: the client learns about it after the link delay.
        close: (code, reason) => {
          connection.toClient.push(() => finish({ code, reason }, false));
        },
      });
      connection.toClient.push(() => {
        if (closed) return;
        open = true;
        handlers.onOpen();
      });
    });

    const transport: Transport = {
      send: (data) => {
        if (closed || !open) return;
        if (this.#lost()) return;
        this.stats.framesUp++;
        this.stats.bytesUp += data.length;
        const copy = data.slice();
        connection.toServer.push(() => !closed && server?.receive(copy));
      },
      close: (code = 1000, reason = '') => finish({ code, reason }, true),
    };
    return transport;
  };

  #lost(): boolean {
    if (this.conditions.dropRate > 0 && this.random() < this.conditions.dropRate) {
      this.stats.dropped++;
      return true;
    }
    return false;
  }
}
