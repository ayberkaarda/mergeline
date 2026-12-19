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
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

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

export type Message =
  | HelloMessage
  | DiffMessage
  | UpdateMessage
  | AckMessage
  | AwarenessMessage
  | ErrorMessage
  | ChunkMessage;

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

function readUint(decoder: decoding.Decoder): number {
  const value = decoding.readVarUint(decoder);
  if (!Number.isSafeInteger(value)) throw new ProtocolError('integer out of range');
  return value;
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
