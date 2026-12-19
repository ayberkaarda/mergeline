import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';

/**
 * Wire protocol shared by the client provider and the relay.
 *
 * Every frame starts with two bytes: the protocol version and the message type. The fields that
 * follow are lib0 variable-length encodings (`varUint`, `varString`, `varUint8Array`), so a frame
 * carries no padding and small numbers take a single byte. See docs/protocol.md.
 */
export const PROTOCOL_VERSION = 1;

export const MessageType = {
  Hello: 0,
  Diff: 1,
  Update: 2,
  Ack: 3,
  Awareness: 4,
  Error: 5,
  Chunk: 6,
  SealedHello: 7,
  SealedDiff: 8,
  SealedAck: 9,
  SealedSnapshot: 10,
  Rotate: 11,
} as const;
export type MessageType = (typeof MessageType)[keyof typeof MessageType];

export const ErrorCode = {
  /** The frame could not be decoded or the message is not valid at this point. */
  BadMessage: 1,
  /** The room token is missing, malformed, expired or for another document. */
  Unauthorized: 2,
  /** The frame uses a protocol version the peer does not speak. */
  UnsupportedVersion: 3,
  /** A message (after reassembly) exceeds the peer's size limit. */
  TooLarge: 4,
  /** The relay could not read or persist the document. */
  Storage: 5,
  /** The peer sent messages faster than they can be processed. */
  Overloaded: 6,
  /** No Hello arrived within the handshake deadline. */
  HandshakeTimeout: 7,
  /** The document is end-to-end encrypted and the client did not present a key. */
  KeyRequired: 8,
  /** The key does not open this encrypted document. */
  KeyRejected: 9,
  /** The relay has plain data for this document and refused the sealed handshake. */
  PlainRoom: 10,
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** Outcome carried by a {@link SealedAckMessage}, independent of the sequence number. */
export const AckStatus = {
  /** Stored: an update under `seq`, a snapshot or rotation covering `seq` (0 in an empty room). */
  Stored: 0,
  /** Not applied because the document moved on meanwhile; catch up and try again. */
  Stale: 1,
  /** Not applied and not worth retrying now: a relay limit (rate, size or quota) refused it. */
  Refused: 2,
} as const;
export type AckStatus = (typeof AckStatus)[keyof typeof AckStatus];

/** Client → relay: opens (or refreshes) a sync session for one document. */
export interface HelloMessage {
  type: typeof MessageType.Hello;
  docId: string;
  /** Room token; empty when the relay does not require one. */
  token: string;
  /** Yjs state vector of the client's document. */
  stateVector: Uint8Array;
}

/** Relay → client: everything the client is missing, plus the relay's own state vector. */
export interface DiffMessage {
  type: typeof MessageType.Diff;
  update: Uint8Array;
  /** Lets the client compute exactly which of its own updates the relay is missing. */
  stateVector: Uint8Array;
}

/**
 * A Yjs update. Client → relay: `ref` is a client-chosen id echoed back in the Ack. Relay →
 * client: `ref` is the sequence number the update was stored under.
 */
export interface UpdateMessage {
  type: typeof MessageType.Update;
  ref: number;
  update: Uint8Array;
}

/** Relay → client: every update up to and including `ref` is durably stored. */
export interface AckMessage {
  type: typeof MessageType.Ack;
  ref: number;
}

/** Either direction: a y-protocols awareness update (presence, cursors, online status). */
export interface AwarenessMessage {
  type: typeof MessageType.Awareness;
  update: Uint8Array;
}

/** Either direction: a fatal error; the sender closes the connection afterwards. */
export interface ErrorMessage {
  type: typeof MessageType.Error;
  code: number;
  message: string;
}

/**
 * One slice of a frame that was too large to send at once. Slices of one transfer are sent in
 * order and reassemble into a complete frame of any other type.
 */
export interface ChunkMessage {
  type: typeof MessageType.Chunk;
  transferId: number;
  index: number;
  total: number;
  bytes: Uint8Array;
}

/**
 * Client → relay: opens (or refreshes) a session for an end-to-end encrypted document. Instead of
 * a state vector the client sends the last sequence number it has applied; the relay cannot read
 * updates, so it cannot compute a Diff from a state vector.
 */
export interface SealedHelloMessage {
  type: typeof MessageType.SealedHello;
  docId: string;
  token: string;
  /** Access proof derived from the document secret; the relay compares its SHA-256. */
  proof: Uint8Array;
  /** Updates with a sequence number up to this one are already applied (0 = none). */
  afterSeq: number;
}

/** One stored ciphertext update of an encrypted document. */
export interface SealedEntry {
  seq: number;
  /** An envelope of kind update (see e2e.ts). */
  bytes: Uint8Array;
}

/** Relay → client: the answer to a SealedHello. */
export interface SealedDiffMessage {
  type: typeof MessageType.SealedDiff;
  /** Key epoch of the document; bumped by every rotation. */
  epoch: number;
  /** Highest sequence number stored for the document. */
  lastSeq: number;
  /** Updates stored after the latest snapshot, so clients know when to compact. */
  sinceSnapshot: number;
  /** Sequence of the room's recovery base, whether or not its snapshot is sent. */
  snapshotSeq: number;
  /** SHA-256 of the recovery base envelope, empty at the start of the log. */
  baseDigest: Uint8Array;
  /** An envelope of kind snapshot, or empty when the client is past the recovery base. */
  snapshot: Uint8Array;
  /** Sequence of the newest checkpoint, or the recovery base when there is no newer one. */
  checkSeq: number;
  /** Newest checkpoint envelope, sent only during a rebuild and verified before use. */
  check: Uint8Array;
  /** Updates after `max(afterSeq, snapshotSeq)`, in sequence order, up to a byte budget. */
  entries: SealedEntry[];
  /** More entries follow: ask again with `afterSeq` = the last entry's `seq`. */
  more: boolean;
}

/**
 * Relay → client: what became of the update, snapshot or rotation with this `ref`. `status` says
 * whether it was stored; `seq` is the sequence number it was stored under (updates) or covers
 * (snapshots and rotations, 0 for a rotation of an empty room).
 */
export interface SealedAckMessage {
  type: typeof MessageType.SealedAck;
  ref: number;
  seq: number;
  status: AckStatus;
}

/**
 * Client → relay: an encrypted snapshot covering every update up to `uptoSeq`. `baseSeq` names the
 * checkpoint the client names as the recovery base. The relay keeps it and every update after
 * it. Sequence 0 with an empty digest names the start of the log.
 */
export interface SealedSnapshotMessage {
  type: typeof MessageType.SealedSnapshot;
  ref: number;
  uptoSeq: number;
  baseSeq: number;
  /** SHA-256 of the named checkpoint envelope, empty at the start of the log. */
  baseDigest: Uint8Array;
  snapshot: Uint8Array;
}

/**
 * Client → relay: replaces the document key. `snapshot` is encrypted under the new key (epoch
 * `epoch`) and must cover the relay's last sequence number.
 */
export interface RotateMessage {
  type: typeof MessageType.Rotate;
  ref: number;
  epoch: number;
  /** SHA-256 of the new access proof. */
  verifier: Uint8Array;
  uptoSeq: number;
  snapshot: Uint8Array;
}

export type Message =
  | HelloMessage
  | DiffMessage
  | UpdateMessage
  | AckMessage
  | AwarenessMessage
  | ErrorMessage
  | ChunkMessage
  | SealedHelloMessage
  | SealedDiffMessage
  | SealedAckMessage
  | SealedSnapshotMessage
  | RotateMessage;

/** Raised for any frame that does not decode to a valid message. */
export class ProtocolError extends Error {
  constructor(
    message: string,
    readonly code: ErrorCode = ErrorCode.BadMessage,
  ) {
    super(message);
    this.name = 'ProtocolError';
  }
}

export function encodeMessage(message: Message): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeUint8(encoder, PROTOCOL_VERSION);
  encoding.writeUint8(encoder, message.type);
  switch (message.type) {
    case MessageType.Hello:
      encoding.writeVarString(encoder, message.docId);
      encoding.writeVarString(encoder, message.token);
      encoding.writeVarUint8Array(encoder, message.stateVector);
      break;
    case MessageType.Diff:
      encoding.writeVarUint8Array(encoder, message.update);
      encoding.writeVarUint8Array(encoder, message.stateVector);
      break;
    case MessageType.Update:
      writeUint(encoder, message.ref);
      encoding.writeVarUint8Array(encoder, message.update);
      break;
    case MessageType.Ack:
      writeUint(encoder, message.ref);
      break;
    case MessageType.Awareness:
      encoding.writeVarUint8Array(encoder, message.update);
      break;
    case MessageType.Error:
      writeUint(encoder, message.code);
      encoding.writeVarString(encoder, message.message);
      break;
    case MessageType.Chunk:
      writeUint(encoder, message.transferId);
      writeUint(encoder, message.index);
      writeUint(encoder, message.total);
      encoding.writeVarUint8Array(encoder, message.bytes);
      break;
    case MessageType.SealedHello:
      encoding.writeVarString(encoder, message.docId);
      encoding.writeVarString(encoder, message.token);
      encoding.writeVarUint8Array(encoder, message.proof);
      writeUint(encoder, message.afterSeq);
      break;
    case MessageType.SealedDiff:
      writeUint(encoder, message.epoch);
      writeUint(encoder, message.lastSeq);
      writeUint(encoder, message.sinceSnapshot);
      writeUint(encoder, message.snapshotSeq);
      encoding.writeVarUint8Array(encoder, message.baseDigest);
      encoding.writeVarUint8Array(encoder, message.snapshot);
      writeUint(encoder, message.checkSeq);
      encoding.writeVarUint8Array(encoder, message.check);
      writeUint(encoder, message.entries.length);
      for (const entry of message.entries) {
        writeUint(encoder, entry.seq);
        encoding.writeVarUint8Array(encoder, entry.bytes);
      }
      encoding.writeUint8(encoder, message.more ? 1 : 0);
      break;
    case MessageType.SealedAck:
      writeUint(encoder, message.ref);
      writeUint(encoder, message.seq);
      encoding.writeUint8(encoder, message.status);
      break;
    case MessageType.SealedSnapshot:
      writeUint(encoder, message.ref);
      writeUint(encoder, message.uptoSeq);
      writeUint(encoder, message.baseSeq);
      encoding.writeVarUint8Array(encoder, message.baseDigest);
      encoding.writeVarUint8Array(encoder, message.snapshot);
      break;
    case MessageType.Rotate:
      writeUint(encoder, message.ref);
      writeUint(encoder, message.epoch);
      encoding.writeVarUint8Array(encoder, message.verifier);
      writeUint(encoder, message.uptoSeq);
      encoding.writeVarUint8Array(encoder, message.snapshot);
      break;
  }
  return encoding.toUint8Array(encoder);
}

/**
 * Decodes one frame. Throws {@link ProtocolError} for anything that is not exactly one valid
 * message: unknown version or type, truncated fields, or trailing bytes.
 */
export function decodeMessage(frame: Uint8Array): Message {
  if (frame.length < 2) throw new ProtocolError('frame too short');
  if (frame[0] !== PROTOCOL_VERSION) {
    throw new ProtocolError(
      `unsupported protocol version ${frame[0]}`,
      ErrorCode.UnsupportedVersion,
    );
  }
  const decoder = decoding.createDecoder(frame);
  decoder.pos = 2;
  let message: Message;
  try {
    message = decodeBody(decoder, frame[1]!);
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    throw new ProtocolError(`malformed frame: ${(error as Error).message}`);
  }
  if (decoding.hasContent(decoder)) throw new ProtocolError('trailing bytes after message');
  return message;
}

function decodeBody(decoder: decoding.Decoder, type: number): Message {
  switch (type) {
    case MessageType.Hello:
      return {
        type,
        docId: decoding.readVarString(decoder),
        token: decoding.readVarString(decoder),
        stateVector: readBytes(decoder),
      };
    case MessageType.Diff:
      return { type, update: readBytes(decoder), stateVector: readBytes(decoder) };
    case MessageType.Update:
      return { type, ref: readUint(decoder), update: readBytes(decoder) };
    case MessageType.Ack:
      return { type, ref: readUint(decoder) };
    case MessageType.Awareness:
      return { type, update: readBytes(decoder) };
    case MessageType.Error:
      return { type, code: readUint(decoder), message: decoding.readVarString(decoder) };
    case MessageType.Chunk: {
      const transferId = readUint(decoder);
      const index = readUint(decoder);
      const total = readUint(decoder);
      if (total < 1 || index >= total) throw new ProtocolError('invalid chunk index');
      return { type, transferId, index, total, bytes: readBytes(decoder) };
    }
    case MessageType.SealedHello:
      return {
        type,
        docId: decoding.readVarString(decoder),
        token: decoding.readVarString(decoder),
        proof: readBytes(decoder),
        afterSeq: readUint(decoder),
      };
    case MessageType.SealedDiff: {
      const epoch = readUint(decoder);
      const lastSeq = readUint(decoder);
      const sinceSnapshot = readUint(decoder);
      const snapshotSeq = readUint(decoder);
      const baseDigest = readDigest(decoder);
      const snapshot = readBytes(decoder);
      const checkSeq = readUint(decoder);
      const check = readBytes(decoder);
      const count = readUint(decoder);
      // Each entry takes at least two bytes: refuse a count the frame cannot hold before
      // allocating anything for it.
      if (count > (decoder.arr.length - decoder.pos) / 2)
        throw new ProtocolError('too many entries');
      const entries: SealedEntry[] = [];
      for (let i = 0; i < count; i++)
        entries.push({ seq: readUint(decoder), bytes: readBytes(decoder) });
      const more = readFlag(decoder);
      return {
        type,
        epoch,
        lastSeq,
        sinceSnapshot,
        snapshotSeq,
        baseDigest,
        snapshot,
        checkSeq,
        check,
        entries,
        more,
      };
    }
    case MessageType.SealedAck: {
      const ref = readUint(decoder);
      const seq = readUint(decoder);
      const status = readUint8(decoder);
      if (status !== AckStatus.Stored && status !== AckStatus.Stale && status !== AckStatus.Refused)
        throw new ProtocolError(`unknown ack status ${status}`);
      return { type, ref, seq, status };
    }
    case MessageType.SealedSnapshot:
      return {
        type,
        ref: readUint(decoder),
        uptoSeq: readUint(decoder),
        baseSeq: readUint(decoder),
        baseDigest: readDigest(decoder),
        snapshot: readBytes(decoder),
      };
    case MessageType.Rotate:
      return {
        type,
        ref: readUint(decoder),
        epoch: readUint(decoder),
        verifier: readBytes(decoder),
        uptoSeq: readUint(decoder),
        snapshot: readBytes(decoder),
      };
    default:
      throw new ProtocolError(`unknown message type ${type}`);
  }
}

/** Reads a length-prefixed byte array as a copy, so it never aliases the (reused) frame buffer. */
function readBytes(decoder: decoding.Decoder): Uint8Array {
  const length = decoding.readVarUint(decoder);
  if (length > decoder.arr.length - decoder.pos) throw new ProtocolError('truncated byte field');
  return decoding.readUint8Array(decoder, length).slice();
}

function readDigest(decoder: decoding.Decoder): Uint8Array {
  const digest = readBytes(decoder);
  if (digest.length !== 0 && digest.length !== 32) throw new ProtocolError('invalid base digest');
  return digest;
}

function readUint(decoder: decoding.Decoder): number {
  const value = decoding.readVarUint(decoder);
  if (!Number.isSafeInteger(value)) throw new ProtocolError('integer out of range');
  return value;
}

function readUint8(decoder: decoding.Decoder): number {
  if (decoder.pos >= decoder.arr.length) throw new ProtocolError('truncated message');
  return decoding.readUint8(decoder);
}

function readFlag(decoder: decoding.Decoder): boolean {
  const value = readUint8(decoder);
  if (value > 1) throw new ProtocolError(`invalid flag ${value}`);
  return value === 1;
}

function writeUint(encoder: encoding.Encoder, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`expected a non-negative safe integer, got ${value}`);
  }
  encoding.writeVarUint(encoder, value);
}

/** True for the two-byte update Yjs produces when there is nothing to send. */
export function isEmptyUpdate(update: Uint8Array): boolean {
  return update.length === 2 && update[0] === 0 && update[1] === 0;
}
