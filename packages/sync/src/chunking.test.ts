import { describe, expect, it } from 'vitest';
import { ChunkAssembler, encodeFrames } from './chunking.js';
import { decodeMessage, ErrorCode, MessageType, ProtocolError, type Message } from './protocol.js';

function bigUpdate(size: number): Message {
  const update = new Uint8Array(size);
  for (let i = 0; i < size; i++) update[i] = (i * 31) % 256;
  return { type: MessageType.Update, ref: 7, update };
}

function counter() {
  let id = 0;
  return () => ++id;
}

describe('chunking', () => {
  it('sends small messages as a single frame', () => {
    const frames = encodeFrames({ type: MessageType.Ack, ref: 1 }, 1024, counter());
    expect(frames).toHaveLength(1);
    expect(decodeMessage(frames[0]!)).toEqual({ type: MessageType.Ack, ref: 1 });
  });

  it('splits large messages into frames under the limit and reassembles them', () => {
    const message = bigUpdate(3 * 1024 * 1024);
    const frames = encodeFrames(message, 256 * 1024, counter());
    expect(frames.length).toBeGreaterThan(12);
    for (const frame of frames) expect(frame.length).toBeLessThanOrEqual(256 * 1024);

    const assembler = new ChunkAssembler({ maxMessageBytes: 8 * 1024 * 1024 });
    const results = frames.map((frame) => assembler.accept(decodeMessage(frame)));
    expect(results.slice(0, -1).every((result) => result === undefined)).toBe(true);
    expect(results.at(-1)).toEqual(message);
  });

  it('interleaves transfers and plain messages', () => {
    const next = counter();
    const a = encodeFrames(bigUpdate(5_000), 1_000, next);
    const b = encodeFrames(bigUpdate(4_000), 1_000, next);
    const assembler = new ChunkAssembler({ maxMessageBytes: 1 << 20 });
    const done: Message[] = [];
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      for (const frame of [a[i], b[i]]) {
        if (!frame) continue;
        const message = assembler.accept(decodeMessage(frame));
        if (message) done.push(message);
      }
      const ack = assembler.accept({ type: MessageType.Ack, ref: i });
      expect(ack).toEqual({ type: MessageType.Ack, ref: i });
    }
    expect(done.map((m) => (m.type === MessageType.Update ? m.update.length : 0)).sort()).toEqual([
      4_000, 5_000,
    ]);
  });

  it('rejects out-of-order, oversized and empty chunks', () => {
    const frames = encodeFrames(bigUpdate(5_000), 1_000, counter()).map(decodeMessage);
    const outOfOrder = new ChunkAssembler({ maxMessageBytes: 1 << 20 });
    outOfOrder.accept(frames[0]!);
    expect(() => outOfOrder.accept(frames[2]!)).toThrow(/out of order/);

    const small = new ChunkAssembler({ maxMessageBytes: 1_500 });
    small.accept(frames[0]!);
    expect(() => small.accept(frames[1]!)).toThrow(
      expect.objectContaining({ code: ErrorCode.TooLarge }),
    );

    const empty = new ChunkAssembler({ maxMessageBytes: 1 << 20 });
    expect(() =>
      empty.accept({
        type: MessageType.Chunk,
        transferId: 1,
        index: 0,
        total: 2,
        bytes: new Uint8Array(),
      }),
    ).toThrow(ProtocolError);
  });

  it('limits concurrent transfers', () => {
    const assembler = new ChunkAssembler({ maxMessageBytes: 1 << 20, maxTransfers: 2 });
    const start = (transferId: number) =>
      assembler.accept({
        type: MessageType.Chunk,
        transferId,
        index: 0,
        total: 2,
        bytes: Uint8Array.of(1),
      });
    start(1);
    start(2);
    expect(() => start(3)).toThrow(expect.objectContaining({ code: ErrorCode.Overloaded }));
  });

  it('rejects a reassembled frame that is itself a chunk', () => {
    const inner = encodeFrames(bigUpdate(3_000), 1_000, counter())[0]!;
    const assembler = new ChunkAssembler({ maxMessageBytes: 1 << 20 });
    expect(() =>
      assembler.accept({
        type: MessageType.Chunk,
        transferId: 9,
        index: 0,
        total: 1,
        bytes: inner,
      }),
    ).toThrow(/nested chunk/);
  });
});
