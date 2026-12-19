import { describe, expect, it } from 'vitest';
import {
  AckStatus,
  decodeMessage,
  encodeMessage,
  ErrorCode,
  isEmptyUpdate,
  MessageType,
  PROTOCOL_VERSION,
  ProtocolError,
  type Message,
} from './protocol.js';
import { prng } from './test-utils.js';

function randomBytes(random: () => number, max: number): Uint8Array {
  const bytes = new Uint8Array(Math.floor(random() * max));
  for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(random() * 256);
  return bytes;
}

function randomString(random: () => number): string {
  const alphabet = 'abcXYZ019-_ çğüşöı€😀';
  const chars = Array.from(alphabet);
  let out = '';
  const length = Math.floor(random() * 40);
  for (let i = 0; i < length; i++) out += chars[Math.floor(random() * chars.length)];
  return out;
}

function randomUint(random: () => number): number {
  const magnitude = Math.floor(random() * 4);
  return Math.floor(random() * [128, 65_536, 2 ** 32, Number.MAX_SAFE_INTEGER][magnitude]!);
}

function randomMessage(random: () => number): Message {
  switch (Math.floor(random() * 12)) {
    case 0:
      return {
        type: MessageType.Hello,
        docId: randomString(random),
        token: randomString(random),
        stateVector: randomBytes(random, 64),
      };
    case 1:
      return {
        type: MessageType.Diff,
        update: randomBytes(random, 512),
        stateVector: randomBytes(random, 64),
      };
    case 2:
      return {
        type: MessageType.Update,
        ref: randomUint(random),
        update: randomBytes(random, 512),
      };
    case 3:
      return { type: MessageType.Ack, ref: randomUint(random) };
    case 4:
      return { type: MessageType.Awareness, update: randomBytes(random, 128) };
    case 5:
      return { type: MessageType.Error, code: randomUint(random), message: randomString(random) };
    case 7:
      return {
        type: MessageType.SealedHello,
        docId: randomString(random),
        token: randomString(random),
        proof: randomBytes(random, 40),
        afterSeq: randomUint(random),
      };
    case 8:
      return {
        type: MessageType.SealedDiff,
        epoch: randomUint(random),
        lastSeq: randomUint(random),
        sinceSnapshot: randomUint(random),
        snapshotSeq: randomUint(random),
        baseDigest: Uint8Array.from({ length: 32 }, () => Math.floor(random() * 256)),
        snapshot: randomBytes(random, 256),
        checkSeq: randomUint(random),
        check: randomBytes(random, 256),
        entries: Array.from({ length: Math.floor(random() * 4) }, () => ({
          seq: randomUint(random),
          bytes: randomBytes(random, 64),
        })),
        more: random() < 0.5,
      };
    case 9:
      return {
        type: MessageType.SealedAck,
        ref: randomUint(random),
        seq: randomUint(random),
        status: AckStatus.Refused,
      };
    case 10:
      return {
        type: MessageType.SealedSnapshot,
        ref: randomUint(random),
        uptoSeq: randomUint(random),
        baseSeq: randomUint(random),
        baseDigest: Uint8Array.from({ length: 32 }, () => Math.floor(random() * 256)),
        snapshot: randomBytes(random, 256),
      };
    case 11:
      return {
        type: MessageType.Rotate,
        ref: randomUint(random),
        epoch: randomUint(random),
        verifier: randomBytes(random, 40),
        uptoSeq: randomUint(random),
        snapshot: randomBytes(random, 256),
      };
    default: {
      const total = 1 + Math.floor(random() * 10);
      return {
        type: MessageType.Chunk,
        transferId: randomUint(random),
        index: Math.floor(random() * total),
        total,
        bytes: randomBytes(random, 256),
      };
    }
  }
}

describe('protocol codec', () => {
  it('round-trips every message type', () => {
    const messages: Message[] = [
      { type: MessageType.Hello, docId: 'doc-1', token: 'tok', stateVector: Uint8Array.of(1, 2) },
      { type: MessageType.Diff, update: Uint8Array.of(0, 0), stateVector: Uint8Array.of() },
      { type: MessageType.Update, ref: 42, update: Uint8Array.of(9, 8, 7) },
      { type: MessageType.Ack, ref: Number.MAX_SAFE_INTEGER },
      {
        type: MessageType.SealedHello,
        docId: 'doc-1',
        token: 'tok',
        proof: new Uint8Array(32).fill(7),
        afterSeq: 12,
      },
      {
        type: MessageType.SealedDiff,
        epoch: 2,
        lastSeq: 9,
        sinceSnapshot: 2,
        snapshotSeq: 7,
        baseDigest: new Uint8Array(32).fill(1),
        snapshot: Uint8Array.of(1, 2, 3),
        checkSeq: 8,
        check: Uint8Array.of(7),
        entries: [
          { seq: 8, bytes: Uint8Array.of(4) },
          { seq: 9, bytes: Uint8Array.of(5, 6) },
        ],
        more: true,
      },
      { type: MessageType.SealedAck, ref: 3, seq: 0, status: AckStatus.Stored },
      {
        type: MessageType.SealedSnapshot,
        ref: 4,
        uptoSeq: 9,
        baseSeq: 2,
        baseDigest: new Uint8Array(32).fill(2),
        snapshot: Uint8Array.of(1),
      },
      {
        type: MessageType.Rotate,
        ref: 5,
        epoch: 3,
        verifier: new Uint8Array(32),
        uptoSeq: 9,
        snapshot: Uint8Array.of(2),
      },
      { type: MessageType.Awareness, update: Uint8Array.of(5) },
      { type: MessageType.Error, code: ErrorCode.Unauthorized, message: 'nope' },
      { type: MessageType.Chunk, transferId: 1, index: 2, total: 3, bytes: Uint8Array.of(1) },
    ];
    for (const message of messages) {
      const frame = encodeMessage(message);
      expect(frame[0]).toBe(PROTOCOL_VERSION);
      expect(frame[1]).toBe(message.type);
      expect(decodeMessage(frame)).toEqual(message);
    }
  });

  it('encodes small messages compactly', () => {
    expect(Array.from(encodeMessage({ type: MessageType.Ack, ref: 5 }))).toEqual([1, 3, 5]);
  });

  it('round-trips random messages', () => {
    const random = prng(1);
    for (let i = 0; i < 2_000; i++) {
      const message = randomMessage(random);
      expect(decodeMessage(encodeMessage(message))).toEqual(message);
    }
  });

  it('rejects every truncation of a valid frame', () => {
    const random = prng(2);
    for (let i = 0; i < 200; i++) {
      const frame = encodeMessage(randomMessage(random));
      for (let cut = 0; cut < frame.length; cut++) {
        expect(() => decodeMessage(frame.subarray(0, cut))).toThrow(ProtocolError);
      }
    }
  });

  it('rejects trailing bytes, unknown types and other versions', () => {
    const frame = encodeMessage({ type: MessageType.Ack, ref: 1 });
    expect(() => decodeMessage(Uint8Array.of(...frame, 0))).toThrow(/trailing/);
    expect(() => decodeMessage(Uint8Array.of(PROTOCOL_VERSION, 99))).toThrow(/unknown/);
    const other = Uint8Array.of(2, ...frame.subarray(1));
    expect(() => decodeMessage(other)).toThrow(
      expect.objectContaining({ code: ErrorCode.UnsupportedVersion }),
    );
  });

  it('only ever throws ProtocolError on random input', () => {
    const random = prng(3);
    for (let i = 0; i < 20_000; i++) {
      const bytes = randomBytes(random, 64);
      // Bias towards the real version byte so the body decoders get exercised.
      if (bytes.length > 0 && random() < 0.9) bytes[0] = PROTOCOL_VERSION;
      if (bytes.length > 1 && random() < 0.9) bytes[1] = Math.floor(random() * 8);
      try {
        decodeMessage(bytes);
      } catch (error) {
        expect(error).toBeInstanceOf(ProtocolError);
      }
    }
  });

  it('copies byte fields so they do not alias the frame', () => {
    const frame = encodeMessage({ type: MessageType.Awareness, update: Uint8Array.of(7, 7) });
    const message = decodeMessage(frame);
    frame.fill(0);
    expect(message).toEqual({ type: MessageType.Awareness, update: Uint8Array.of(7, 7) });
  });

  it('refuses to encode negative or unsafe integers', () => {
    expect(() => encodeMessage({ type: MessageType.Ack, ref: -1 })).toThrow(RangeError);
    expect(() => encodeMessage({ type: MessageType.Ack, ref: 2 ** 60 })).toThrow(RangeError);
  });

  it('recognises the empty Yjs update', () => {
    expect(isEmptyUpdate(Uint8Array.of(0, 0))).toBe(true);
    expect(isEmptyUpdate(Uint8Array.of(0, 1))).toBe(false);
  });

  it('refuses a SealedDiff whose entry count the frame cannot hold', () => {
    // Version, type, epoch, lastSeq, since, snapshotSeq, empty digest, empty snapshot,
    // checkSeq, empty check, count 100.
    const frame = Uint8Array.of(
      PROTOCOL_VERSION,
      MessageType.SealedDiff,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      100,
    );
    expect(() => decodeMessage(frame)).toThrow(ProtocolError);
  });

  it('refuses a checkpoint digest with an invalid length', () => {
    const snapshot = encodeMessage({
      type: MessageType.SealedSnapshot,
      ref: 1,
      uptoSeq: 2,
      baseSeq: 1,
      baseDigest: Uint8Array.of(1),
      snapshot: Uint8Array.of(2),
    });
    expect(() => decodeMessage(snapshot)).toThrow('invalid base digest');
  });

  it('refuses an unknown ack status and a flag other than 0 or 1', () => {
    const ack = encodeMessage({ type: MessageType.SealedAck, ref: 1, seq: 0, status: 0 });
    ack[ack.length - 1] = 7;
    expect(() => decodeMessage(ack)).toThrow(ProtocolError);
    const diff = encodeMessage({
      type: MessageType.SealedDiff,
      epoch: 0,
      lastSeq: 0,
      sinceSnapshot: 0,
      snapshotSeq: 0,
      baseDigest: new Uint8Array(),
      snapshot: new Uint8Array(),
      checkSeq: 0,
      check: new Uint8Array(),
      entries: [],
      more: false,
    });
    diff[diff.length - 1] = 2;
    expect(() => decodeMessage(diff)).toThrow(ProtocolError);
  });
});
