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

/** A frame put on the wire, as reported to {@link SimulatedLinkOptions.onFrame}. */
export interface LinkFrame {
  /** Unique per link. */
  id: number;
  /** `up` travels from the client to the server, `down` from the server to the client. */
  direction: 'up' | 'down';
  frame: Uint8Array;
  /** When the frame was sent and when it is due to arrive (ms since the epoch). */
  sentAt: number;
  arriveAt: number;
}

/** How a frame left the wire: it arrived, or the connection was cut while it travelled. */
export type FrameOutcome = 'delivered' | 'cut';

export interface SimulatedLinkOptions extends Partial<LinkConditions> {
  accept: AcceptFn;
  /** Random source in [0, 1); injectable for reproducible runs. */
  random?: () => number;
  /** Called for every frame put on the wire (lost frames are counted in stats, not reported). */
  onFrame?: (frame: LinkFrame) => void;
  /** Called once a reported frame has arrived or was discarded by a cut. */
  onFrameSettled?: (id: number, outcome: FrameOutcome) => void;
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
  #timers = new Map<ReturnType<typeof setTimeout>, number | undefined>();
  #immediate = new Set<number>();

  constructor(
    readonly link: SimulatedLink,
    readonly direction: LinkFrame['direction'],
  ) {}

  /** Schedules `deliver` after the link delay; `frame` is reported to the link's observer. */
  push(deliver: () => void, frame?: Uint8Array): void {
    const { latencyMs, jitterMs } = this.link.conditions;
    const now = Date.now();
    if (latencyMs <= 0 && jitterMs <= 0 && this.#timers.size === 0) {
      const id = frame && this.link.reportFrame(this.direction, frame, now, now);
      if (id !== undefined) this.#immediate.add(id);
      queueMicrotask(() => {
        if (id !== undefined) {
          if (!this.#immediate.delete(id)) return;
          this.link.settleFrame(id, 'delivered');
        }
        deliver();
      });
      return;
    }
    const jitter = jitterMs > 0 ? this.link.random() * jitterMs : 0;
    const at = Math.max(now + latencyMs + jitter, this.#lastDelivery);
    this.#lastDelivery = at;
    const id = frame && this.link.reportFrame(this.direction, frame, now, at);
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      if (id !== undefined) this.link.settleFrame(id, 'delivered');
      deliver();
    }, at - now);
    this.#timers.set(timer, id);
  }

  clear(): void {
    for (const [timer, id] of this.#timers) {
      clearTimeout(timer);
      if (id !== undefined) this.link.settleFrame(id, 'cut');
    }
    this.#timers.clear();
    for (const id of this.#immediate) this.link.settleFrame(id, 'cut');
    this.#immediate.clear();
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
  readonly #onFrame: SimulatedLinkOptions['onFrame'];
  readonly #onFrameSettled: SimulatedLinkOptions['onFrameSettled'];
  #nextFrameId = 1;
  #inFlight = 0;

  constructor({
    accept,
    random = Math.random,
    onFrame,
    onFrameSettled,
    ...conditions
  }: SimulatedLinkOptions) {
    this.#accept = accept;
    this.random = random;
    this.#onFrame = onFrame;
    this.#onFrameSettled = onFrameSettled;
    this.conditions = { online: true, latencyMs: 0, jitterMs: 0, dropRate: 0, ...conditions };
  }

  /** Frames on the wire right now, in both directions. */
  get inFlight(): number {
    return this.#inFlight;
  }

  /** @internal */
  reportFrame(
    direction: LinkFrame['direction'],
    frame: Uint8Array,
    sentAt: number,
    arriveAt: number,
  ): number {
    const id = this.#nextFrameId++;
    this.#inFlight++;
    this.#onFrame?.({ id, direction, frame, sentAt, arriveAt });
    return id;
  }

  /** @internal */
  settleFrame(id: number, outcome: FrameOutcome): void {
    this.#inFlight--;
    this.#onFrameSettled?.(id, outcome);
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
      toClient: new Lane(this, 'down'),
      toServer: new Lane(this, 'up'),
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
          connection.toClient.push(() => !closed && handlers.onMessage(copy), copy);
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
        connection.toServer.push(() => !closed && server?.receive(copy), copy);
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
