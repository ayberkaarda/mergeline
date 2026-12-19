import { decodeMessage, encodeMessage, ErrorCode, MessageType, ProtocolError } from './protocol.js';
import type { ChunkMessage, Message } from './protocol.js';

/** Bytes a Chunk frame adds around its slice: version, type and four varints (generous). */
const CHUNK_OVERHEAD = 2 + 4 * 10;

/**
 * Encodes a message into one or more frames, none larger than `maxFrameBytes`. Messages that fit
 * are sent as a single frame; larger ones are split into ordered Chunk frames that the receiver
 * reassembles with a {@link ChunkAssembler}.
 */
export function encodeFrames(
  message: Message,
  maxFrameBytes: number,
  nextTransferId: () => number,
): Uint8Array[] {
  if (message.type === MessageType.Chunk) throw new RangeError('cannot chunk a Chunk message');
  const frame = encodeMessage(message);
  if (frame.length <= maxFrameBytes) return [frame];
  const sliceBytes = maxFrameBytes - CHUNK_OVERHEAD;
  if (sliceBytes < 1) throw new RangeError(`maxFrameBytes ${maxFrameBytes} is too small`);
  const total = Math.ceil(frame.length / sliceBytes);
  const transferId = nextTransferId();
  const frames: Uint8Array[] = [];
  for (let index = 0; index < total; index++) {
    const bytes = frame.subarray(index * sliceBytes, (index + 1) * sliceBytes);
    frames.push(encodeMessage({ type: MessageType.Chunk, transferId, index, total, bytes }));
  }
  return frames;
}

export interface ChunkAssemblerOptions {
  /** Largest reassembled frame accepted, in bytes. */
  maxMessageBytes: number;
  /** Transfers that may be in progress at the same time. */
  maxTransfers?: number;
  /** Most slices one transfer may have; bounds per-slice bookkeeping. */
  maxSlices?: number;
  /** A transfer that sees no slice for this long is dropped. */
  transferTimeoutMs?: number;
  /** Clock, injectable for tests. */
  now?: () => number;
}

interface Transfer {
  total: number;
  parts: Uint8Array[];
  bytes: number;
  lastSeen: number;
}

/**
 * Reassembles Chunk frames. Transports are reliable and ordered, so slices of a transfer must
 * arrive in order; anything else, a transfer over the size limit, or too many concurrent
 * transfers is a protocol violation.
 */
export class ChunkAssembler {
  readonly #transfers = new Map<number, Transfer>();
  readonly #maxMessageBytes: number;
  readonly #maxTransfers: number;
  readonly #maxSlices: number;
  readonly #timeoutMs: number;
  readonly #now: () => number;
  /** Bytes held by all partial transfers together; capped at the message limit. */
  #buffered = 0;
  #sweep: ReturnType<typeof setTimeout> | undefined;

  constructor({
    maxMessageBytes,
    maxTransfers = 4,
    maxSlices = 4096,
    transferTimeoutMs = 60_000,
    now = Date.now,
  }: ChunkAssemblerOptions) {
    this.#maxMessageBytes = maxMessageBytes;
    this.#maxTransfers = maxTransfers;
    this.#maxSlices = maxSlices;
    this.#timeoutMs = transferTimeoutMs;
    this.#now = now;
  }

  /** Bytes currently held by unfinished transfers. */
  get bufferedBytes(): number {
    return this.#buffered;
  }

  /**
   * Feeds one decoded message. Returns the message to handle: the input itself when it is not a
   * chunk, the reassembled message when a transfer completes, or `undefined` while one is still
   * in progress.
   */
  accept(message: Message): Message | undefined {
    if (message.type !== MessageType.Chunk) return message;
    return this.#acceptChunk(message);
  }

  #acceptChunk({ transferId, index, total, bytes }: ChunkMessage): Message | undefined {
    // Every slice carries at least one byte, which also bounds the number of slices.
    if (bytes.length === 0) throw new ProtocolError('empty chunk');
    if (total > this.#maxSlices || total > this.#maxMessageBytes) {
      throw new ProtocolError('chunked message has too many slices', ErrorCode.TooLarge);
    }
    const now = this.#now();
    this.#expire(now);
    let transfer = this.#transfers.get(transferId);
    if (!transfer) {
      if (index !== 0) throw new ProtocolError('chunk transfer does not start at index 0');
      if (this.#transfers.size >= this.#maxTransfers) {
        throw new ProtocolError('too many concurrent chunk transfers', ErrorCode.Overloaded);
      }
      transfer = { total, parts: [], bytes: 0, lastSeen: now };
      this.#transfers.set(transferId, transfer);
    }
    if (transfer.total !== total || transfer.parts.length !== index) {
      throw new ProtocolError('chunk out of order');
    }
    transfer.bytes += bytes.length;
    this.#buffered += bytes.length;
    transfer.lastSeen = now;
    if (transfer.bytes > this.#maxMessageBytes || this.#buffered > this.#maxMessageBytes) {
      throw new ProtocolError('chunked messages exceed the size limit', ErrorCode.TooLarge);
    }
    transfer.parts.push(bytes);
    if (transfer.parts.length < total) {
      this.#scheduleSweep();
      return undefined;
    }

    this.#drop(transferId, transfer);
    const frame = new Uint8Array(transfer.bytes);
    let offset = 0;
    for (const part of transfer.parts) {
      frame.set(part, offset);
      offset += part.length;
    }
    const inner = decodeMessage(frame);
    if (inner.type === MessageType.Chunk) throw new ProtocolError('nested chunk');
    return inner;
  }

  /** Drops partial transfers, e.g. when the connection closes. */
  reset(): void {
    this.#transfers.clear();
    this.#buffered = 0;
    clearTimeout(this.#sweep);
    this.#sweep = undefined;
  }

  /** Frees stalled transfers even when no further frame arrives to trigger the check. */
  #scheduleSweep(): void {
    if (this.#sweep !== undefined) return;
    this.#sweep = setTimeout(() => {
      this.#sweep = undefined;
      this.#expire(this.#now());
      if (this.#transfers.size > 0) this.#scheduleSweep();
    }, this.#timeoutMs);
  }

  #drop(transferId: number, transfer: Transfer): void {
    this.#transfers.delete(transferId);
    this.#buffered -= transfer.bytes;
  }

  #expire(now: number): void {
    for (const [transferId, transfer] of this.#transfers) {
      if (now - transfer.lastSeen > this.#timeoutMs) this.#drop(transferId, transfer);
    }
  }
}
