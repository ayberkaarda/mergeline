import { WasmTextDoc } from '@mergeline/crdt-wasm';
import {
  decodeMessage,
  encodeMessage,
  ErrorCode,
  type Message,
  MessageType,
} from '@mergeline/sync';
import type { PeerHandle, PeerSocket } from '@mergeline/sync/server';

/** Replica id of the relay's own copy; it never edits, so it never mints items. */
const RELAY_REPLICA = 0;

/** Called with every change the relay accepted, and the connection it came from. */
export type CommitListener = (update: Uint8Array, peerId: string) => void;

interface Peer {
  readonly id: string;
  readonly socket: PeerSocket;
  /** Set once its Hello arrived: from then on it receives other clients' updates. */
  joined: boolean;
}

/**
 * An in-page relay for the Mergeline CRDT, speaking the same frames as the Yjs relay (Hello,
 * Diff, Update, Ack) with the CRDT's own update and state-vector bytes inside. It keeps one
 * replica of the document: a Hello is answered with everything the client is missing, an Update
 * is applied, acknowledged and forwarded (only its new part) to every other joined client.
 */
export class CrdtRelay {
  readonly doc = new WasmTextDoc(RELAY_REPLICA);
  readonly #peers = new Set<Peer>();
  readonly #listeners = new Set<CommitListener>();
  #stored = 0;
  #closed = false;

  /** Updates that changed the relay's document, the seed included. */
  get logSize(): number {
    return this.#stored;
  }

  /** Stores the starting content, as a relay that already holds the room would. */
  seed(update: Uint8Array): void {
    this.doc.applyUpdate(update);
    this.#stored++;
  }

  onCommit(listener: CommitListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  accept(socket: PeerSocket, peerId: string): PeerHandle {
    const peer: Peer = { id: peerId, socket, joined: false };
    if (this.#closed) {
      socket.close(1001, 'relay closed');
      return { receive: () => undefined, closed: () => undefined };
    }
    this.#peers.add(peer);
    return {
      receive: (frame) => this.#receive(peer, frame),
      closed: () => this.#peers.delete(peer),
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const peer of this.#peers) peer.socket.close(1001, 'relay closed');
    this.#peers.clear();
    this.#listeners.clear();
    this.doc.destroy();
  }

  #receive(peer: Peer, frame: Uint8Array): void {
    if (this.#closed || !this.#peers.has(peer)) return;
    let message: Message;
    try {
      message = decodeMessage(frame);
    } catch {
      this.#fail(peer, ErrorCode.BadMessage, 'undecodable frame');
      return;
    }
    switch (message.type) {
      case MessageType.Hello: {
        let update: Uint8Array;
        try {
          update = this.doc.encodeUpdateSince(message.stateVector);
        } catch {
          this.#fail(peer, ErrorCode.BadMessage, 'bad state vector');
          return;
        }
        peer.joined = true;
        send(peer, {
          type: MessageType.Diff,
          update,
          stateVector: this.doc.encodeStateVector(),
        });
        return;
      }
      case MessageType.Update: {
        let accepted: Uint8Array | undefined;
        const stop = this.doc.onUpdate((update) => {
          accepted = update;
        });
        try {
          this.doc.applyUpdate(message.update, peer.id);
        } catch {
          this.#fail(peer, ErrorCode.BadMessage, 'update rejected');
          return;
        } finally {
          stop();
        }
        // Confirms this update only, not every earlier ref: on a lossy link an earlier one may
        // never have arrived, and the client keeps that one queued.
        send(peer, { type: MessageType.Ack, ref: message.ref });
        if (accepted) this.#commit(peer, accepted);
        return;
      }
      default:
        // Presence is not part of this engine; acknowledgements only travel to clients.
        return;
    }
  }

  #commit(from: Peer, update: Uint8Array): void {
    const ref = ++this.#stored;
    for (const peer of this.#peers) {
      if (peer !== from && peer.joined) send(peer, { type: MessageType.Update, ref, update });
    }
    for (const listener of [...this.#listeners]) listener(update, from.id);
  }

  #fail(peer: Peer, code: ErrorCode, reason: string): void {
    send(peer, { type: MessageType.Error, code, message: reason });
    this.#peers.delete(peer);
    peer.socket.close(1008, reason);
  }
}

function send(peer: Peer, message: Message): void {
  peer.socket.send(encodeMessage(message));
}
