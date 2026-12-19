import {
  decodeMessage,
  type DiffMessage,
  type FrameOutcome,
  isEmptyUpdate,
  type LinkFrame,
  MessageType,
  type UpdateMessage,
} from '@mergeline/sync';
import type { Slot } from './scenarios';

/** Packets kept for the relay lane. */
const PACKET_HISTORY = 40;

export type PacketKind = 'Hello' | 'Diff' | 'Update' | 'Ack' | 'Awareness' | 'Error' | 'Chunk';

/** A frame on one client's link, as shown in the relay lane. */
export interface Packet {
  readonly key: string;
  readonly slot: Slot;
  readonly direction: LinkFrame['direction'];
  readonly kind: PacketKind;
  readonly bytes: number;
  /** Update ref (client → relay) or acknowledged ref (Ack). */
  readonly ref: number | undefined;
  /** Whether it carries document changes (an Update, or a Diff that is not empty). */
  readonly carriesUpdate: boolean;
  readonly sentAt: number;
  readonly arriveAt: number;
  readonly outcome: FrameOutcome | undefined;
  /** For client updates: time from sending to the relay's acknowledgement arriving. */
  readonly ackedAfterMs: number | undefined;
  /**
   * Worth listing in the relay lane: document changes, and the handshake that opens a
   * connection. Periodic re-handshakes, acknowledgements and presence are left out.
   */
  readonly notable: boolean;
}

type MutablePacket = { -readonly [K in keyof Packet]: Packet[K] };

/**
 * Whether a Diff or Update on its way down would still change the client's document. Periodic
 * handshakes resend what the client already has; those do not count as changes on the way.
 */
export type ChangesClient = (slot: Slot, message: DiffMessage | UpdateMessage) => boolean;

function describeFrame(frame: Uint8Array): {
  kind: PacketKind;
  ref: number | undefined;
  carriesUpdate: boolean;
  message: DiffMessage | UpdateMessage | undefined;
} {
  try {
    const message = decodeMessage(frame);
    switch (message.type) {
      case MessageType.Hello:
        return { kind: 'Hello', ref: undefined, carriesUpdate: false, message: undefined };
      case MessageType.Diff:
        return {
          kind: 'Diff',
          ref: undefined,
          carriesUpdate: !isEmptyUpdate(message.update),
          message,
        };
      case MessageType.Update:
        return { kind: 'Update', ref: message.ref, carriesUpdate: true, message };
      case MessageType.Ack:
        return { kind: 'Ack', ref: message.ref, carriesUpdate: false, message: undefined };
      case MessageType.Awareness:
        return { kind: 'Awareness', ref: undefined, carriesUpdate: false, message: undefined };
      case MessageType.Error:
        return { kind: 'Error', ref: undefined, carriesUpdate: false, message: undefined };
      case MessageType.Chunk:
        return { kind: 'Chunk', ref: undefined, carriesUpdate: true, message: undefined };
    }
  } catch {
    // Not a frame of this protocol; shown as raw bytes.
  }
  return { kind: 'Chunk', ref: undefined, carriesUpdate: false, message: undefined };
}

/** The frames on every client's link that the relay lane shows, newest last. */
export class PacketLog {
  readonly #changesClient: ChangesClient;
  #packets: MutablePacket[] = [];
  /** Connection number on which each client's handshake was last listed. */
  #opened = new Map<string, number>();

  constructor(changesClient: ChangesClient) {
    this.#changesClient = changesClient;
  }

  /** Copies of the packets, for a snapshot. */
  list(): Packet[] {
    return this.#packets.map((packet) => ({ ...packet }));
  }

  /** Frames with document changes still on the wire. */
  onWire(): number {
    return this.#packets.filter((packet) => packet.outcome === undefined && packet.carriesUpdate)
      .length;
  }

  clear(): void {
    this.#packets = [];
    this.#opened.clear();
  }

  /** Drops a client that left. */
  forget(slot: Slot): void {
    this.#opened.delete(`${slot}:Hello`);
    this.#opened.delete(`${slot}:Diff`);
    this.#packets = this.#packets.filter((packet) => packet.slot !== slot);
  }

  /** A frame put on a client's link; `connection` counts that link's connections so far. */
  frame(slot: Slot, generation: number, frame: LinkFrame, connection: number): void {
    const { message, ...description } = describeFrame(frame.frame);
    if (description.carriesUpdate && frame.direction === 'down' && message) {
      description.carriesUpdate = this.#changesClient(slot, message);
    }
    const opensConnection =
      (description.kind === 'Hello' && frame.direction === 'up') ||
      (description.kind === 'Diff' && frame.direction === 'down')
        ? this.#opened.get(`${slot}:${description.kind}`) !== connection
        : false;
    if (opensConnection) this.#opened.set(`${slot}:${description.kind}`, connection);
    this.#packets.push({
      key: `${slot}-${generation}-${frame.id}`,
      slot,
      direction: frame.direction,
      ...description,
      bytes: frame.frame.length,
      sentAt: frame.sentAt,
      arriveAt: frame.arriveAt,
      outcome: undefined,
      ackedAfterMs: undefined,
      notable: description.carriesUpdate || opensConnection,
    });
    if (this.#packets.length > PACKET_HISTORY) {
      // Drop the oldest settled packets first; frames still on the wire stay visible.
      const excess = this.#packets.length - PACKET_HISTORY;
      let removed = 0;
      this.#packets = this.#packets.filter(
        (packet) => packet.outcome === undefined || removed++ >= excess,
      );
    }
  }

  /** A frame arrived or was cut; returns false when it is not listed (any more). */
  settled(slot: Slot, generation: number, id: number, outcome: FrameOutcome): boolean {
    const key = `${slot}-${generation}-${id}`;
    const packet = this.#packets.find((candidate) => candidate.key === key);
    if (!packet) return false;
    packet.outcome = outcome;
    if (outcome === 'delivered' && packet.kind === 'Ack' && packet.ref !== undefined) {
      const now = Date.now();
      for (const update of this.#packets) {
        if (
          update.slot === slot &&
          update.direction === 'up' &&
          update.kind === 'Update' &&
          update.outcome === 'delivered' &&
          update.ackedAfterMs === undefined &&
          update.ref !== undefined &&
          update.ref === packet.ref
        ) {
          update.ackedAfterMs = now - update.sentAt;
        }
      }
    }
    return true;
  }
}
