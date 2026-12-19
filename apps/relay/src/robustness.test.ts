import { once } from 'node:events';
import {
  AckStatus,
  decodeMessage,
  DocumentCipher,
  encodeMessage,
  ErrorCode,
  generateSecret,
  MessageType,
  SyncProvider,
  webSocketTransport,
  type Message,
  type SealedAckMessage,
} from '@mergeline/sync';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { issueRoomToken } from './auth.js';
import { createRelayServer, type RelayServer } from './server.js';
import { SqliteStorage } from './storage/index.js';

/**
 * Malformed and abusive clients against a real relay over real WebSockets. Every case checks the
 * answer docs/protocol.md specifies (an Error with its code, then close code 4000 + code), and
 * that two well-behaved clients in the same room keep syncing afterwards.
 */

const SECRET = 'robustness-secret-'.padEnd(48, 'x');
const ORIGIN = 'http://app.test';
const MAX_PAYLOAD = 64 * 1024;
const MAX_MESSAGE = 256 * 1024;
const MARKER = 'relay-must-never-store-this';

const closeCode = (code: ErrorCode) => 4000 + code;

interface Relay {
  port: number;
  storage: SqliteStorage;
  /** Rejections the relay counted so far, by reason (its own metric). */
  rejections(): Promise<Map<string, number>>;
  health(): Promise<{ clients: number; rooms: number }>;
  close(): Promise<void>;
}

async function startRelay(): Promise<Relay> {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
  const meterProvider = new MeterProvider({ readers: [reader] });
  const storage = new SqliteStorage(':memory:');
  await storage.migrate();
  const server: RelayServer = createRelayServer({
    storage,
    tokenSecret: SECRET,
    allowedOrigins: [ORIGIN],
    demoTokens: true,
    maxPayloadBytes: MAX_PAYLOAD,
    maxMessageBytes: MAX_MESSAGE,
    rooms: { helloTimeoutMs: 1_000 },
    meter: meterProvider.getMeter('robustness'),
  });
  const port = await server.listen(0, '127.0.0.1');
  return {
    port,
    storage,
    async rejections() {
      await reader.forceFlush();
      const counts = new Map<string, number>();
      const latest = exporter.getMetrics().at(-1);
      exporter.reset();
      for (const scope of latest?.scopeMetrics ?? []) {
        for (const metric of scope.metrics) {
          if (metric.descriptor.name !== 'mergeline.relay.rejections') continue;
          for (const point of metric.dataPoints) {
            counts.set(String(point.attributes.reason), point.value as number);
          }
        }
      }
      return counts;
    },
    async health() {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      return (await res.json()) as { clients: number; rooms: number };
    },
    async close() {
      await server.close();
      await storage.close();
      await meterProvider.shutdown();
    },
  };
}

const token = (docId: string) => issueRoomToken(SECRET, docId, 60).token;

/** Two well-behaved providers in one room. `check` makes them edit and converge. */
async function honestPair(relay: Relay, docId: string, secret?: Uint8Array) {
  const member = async () => {
    const doc = new Y.Doc();
    const provider = new SyncProvider(
      doc,
      docId,
      webSocketTransport(`ws://127.0.0.1:${relay.port}/rooms/${docId}`),
      {
        token: () => token(docId),
        backoff: { baseMs: 20, maxMs: 200 },
        ...(secret ? { encryption: await DocumentCipher.create(docId, secret) } : {}),
      },
    );
    return { doc, text: doc.getText('t'), provider };
  };
  const a = await member();
  const b = await member();
  await Promise.all([a.provider.whenSynced(), b.provider.whenSynced()]);
  let round = 0;
  return {
    a,
    b,
    /** Both members edit; both end with the same text containing both edits. */
    async check() {
      round++;
      a.text.insert(a.text.length, `a${round} `);
      b.text.insert(0, `b${round} `);
      await until(
        () =>
          a.provider.synced &&
          b.provider.synced &&
          a.text.toString() === b.text.toString() &&
          a.text.toString().includes(`a${round} `) &&
          a.text.toString().includes(`b${round} `),
      );
    },
    destroy: () => Promise.all([a.provider.destroyAsync(), b.provider.destroyAsync()]),
  };
}

/** A raw WebSocket client that sends whatever bytes it is told to. */
async function rawClient(relay: Relay, docId: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/rooms/${docId}`);
  const received: Message[] = [];
  const waiters: Array<() => void> = [];
  ws.on('message', (data: Buffer) => {
    received.push(decodeMessage(new Uint8Array(data)));
    for (const wake of waiters.splice(0)) wake();
  });
  ws.on('error', () => undefined);
  let code: number | undefined;
  const closed = once(ws, 'close').then(([closeWith]) => (code = closeWith as number));
  await once(ws, 'open');
  const errors = () =>
    received.flatMap((message) => (message.type === MessageType.Error ? [message.code] : []));
  const client = {
    ws,
    received,
    send(message: Message | Uint8Array) {
      ws.send(message instanceof Uint8Array ? message : encodeMessage(message));
    },
    get closeCode() {
      return code;
    },
    /** Resolves with the close code once the relay closed the connection. */
    closed: () => closed,
    of: (type: number) => received.filter((message) => message.type === type),
    async waitFor(type: number, count = 1) {
      await until(() => client.of(type).length >= count || code !== undefined);
      if (client.of(type).length < count) {
        throw new Error(`closed with ${code} (errors ${errors().join(',')}) instead of ${type}`);
      }
      return client.of(type).at(count - 1)!;
    },
    /** Asserts the relay answered with Error `expected` and closed with 4000 + `expected`. */
    async rejectedWith(expected: ErrorCode, what = '') {
      const code = await withTimeout(closed, 3_000, `close for ${what}`);
      expect(errors().at(-1), what).toBe(expected);
      expect(code, what).toBe(closeCode(expected));
    },
    async hello() {
      client.send({
        type: MessageType.Hello,
        docId,
        token: token(docId),
        stateVector: Y.encodeStateVector(new Y.Doc()),
      });
      await client.waitFor(MessageType.Diff);
    },
    async sealedHello(proof: Uint8Array, afterSeq = 0) {
      client.send({ type: MessageType.SealedHello, docId, token: token(docId), proof, afterSeq });
    },
  };
  return client;
}

describe('relay under malformed frames', () => {
  const DOC = 'codec-room';
  let relay: Relay;
  let pair: Awaited<ReturnType<typeof honestPair>>;

  beforeAll(async () => {
    relay = await startRelay();
    pair = await honestPair(relay, DOC);
    await pair.check();
  });
  afterAll(async () => {
    await pair.destroy();
    await relay.close();
  });

  const validHello = () =>
    encodeMessage({
      type: MessageType.Hello,
      docId: DOC,
      token: token(DOC),
      stateVector: Y.encodeStateVector(new Y.Doc()),
    });

  it('refuses each malformed frame with the documented error and keeps the room working', async () => {
    const hello = validHello();
    const huge = varUint(2 ** 40);
    const cases: Array<[string, Uint8Array, ErrorCode]> = [
      ['an empty frame', new Uint8Array(0), ErrorCode.BadMessage],
      ['a lone version byte', Uint8Array.of(1), ErrorCode.BadMessage],
      ['version 0', Uint8Array.of(0, MessageType.Hello), ErrorCode.UnsupportedVersion],
      ['version 2', withByte(hello, 0, 2), ErrorCode.UnsupportedVersion],
      ['version 255', withByte(hello, 0, 255), ErrorCode.UnsupportedVersion],
      ['type 12', Uint8Array.of(1, 12, 0), ErrorCode.BadMessage],
      ['type 99', Uint8Array.of(1, 99), ErrorCode.BadMessage],
      ['type 255', Uint8Array.of(1, 255, 1, 2, 3), ErrorCode.BadMessage],
      ['a trailing byte', Uint8Array.of(...hello, 0), ErrorCode.BadMessage],
      [
        'a byte field longer than the frame',
        Uint8Array.of(1, MessageType.Update, 1, ...varUint(1_000), 1, 2, 3),
        ErrorCode.BadMessage,
      ],
      [
        'a string length of 2^40',
        Uint8Array.of(1, MessageType.Hello, ...huge, 1, 2),
        ErrorCode.BadMessage,
      ],
      [
        'a varint past 2^53',
        Uint8Array.of(1, MessageType.Update, ...new Array<number>(9).fill(0xff), 0x7f, 0),
        ErrorCode.BadMessage,
      ],
      [
        'a varint without its last byte',
        Uint8Array.of(1, MessageType.Update, ...new Array<number>(20).fill(0x80)),
        ErrorCode.BadMessage,
      ],
      [
        'a Diff from a client',
        encodeMessage({
          type: MessageType.Diff,
          update: Uint8Array.of(0, 0),
          stateVector: Uint8Array.of(0),
        }),
        ErrorCode.BadMessage,
      ],
      [
        'an Ack from a client',
        encodeMessage({ type: MessageType.Ack, ref: 1 }),
        ErrorCode.BadMessage,
      ],
      [
        'an Error from a client',
        encodeMessage({ type: MessageType.Error, code: 1, message: 'x' }),
        ErrorCode.BadMessage,
      ],
      [
        'a SealedAck from a client',
        encodeMessage({ type: MessageType.SealedAck, ref: 1, seq: 1, status: AckStatus.Stored }),
        ErrorCode.BadMessage,
      ],
      [
        'an Update before Hello',
        encodeMessage({ type: MessageType.Update, ref: 1, update: Uint8Array.of(0, 0) }),
        ErrorCode.BadMessage,
      ],
      [
        'a Hello for another document than the URL',
        encodeMessage({
          type: MessageType.Hello,
          docId: 'elsewhere',
          token: token('elsewhere'),
          stateVector: Uint8Array.of(0),
        }),
        ErrorCode.BadMessage,
      ],
    ];
    // Every prefix of a valid Hello.
    for (let length = 2; length < hello.length; length += 7) {
      cases.push([
        `a Hello cut to ${length} bytes`,
        hello.subarray(0, length),
        ErrorCode.BadMessage,
      ]);
    }
    const before = await relay.storage.lastSeq(DOC);
    await Promise.all(
      cases.map(async ([what, frame, expected]) => {
        const raw = await rawClient(relay, DOC);
        raw.send(frame);
        await raw.rejectedWith(expected, what);
      }),
    );

    const text = await rawClient(relay, DOC);
    text.ws.send('{"type":"hello"}');
    expect(await text.closed()).toBe(1003);

    expect(await relay.storage.lastSeq(DOC)).toBe(before);
    expect((await relay.rejections()).get('bad_message')).toBeGreaterThanOrEqual(cases.length - 3);
    await pair.check();
  });

  it('closes a member that sends a malformed update after Hello, storing nothing', async () => {
    const member = await rawClient(relay, DOC);
    await member.hello();
    const before = await relay.storage.lastSeq(DOC);
    member.send({ type: MessageType.Update, ref: 1, update: Uint8Array.of(5, 200, 1, 3) });
    await member.rejectedWith(ErrorCode.BadMessage, 'malformed Yjs update');

    const garbage = await rawClient(relay, DOC);
    await garbage.hello();
    garbage.send(Uint8Array.of(1, MessageType.Awareness, ...varUint(50), 1));
    await garbage.rejectedWith(ErrorCode.BadMessage, 'truncated awareness');
    expect(await relay.storage.lastSeq(DOC)).toBe(before);
    await pair.check();
  });

  it('contains 500 seeded random frames', async () => {
    const random = prng(0x5eed);
    const pick = (n: number) => Math.floor(random() * n);
    const bytes = (n: number) => Array.from({ length: n }, () => pick(256));
    const valid = [
      validHello(),
      encodeMessage({ type: MessageType.Update, ref: 3, update: Uint8Array.of(1, 0, 0) }),
      encodeMessage({ type: MessageType.Awareness, update: Uint8Array.of(1, 5, 1, 2, 123, 125) }),
      encodeMessage({
        type: MessageType.Chunk,
        transferId: 1,
        index: 0,
        total: 1,
        bytes: Uint8Array.of(1, 3, 0),
      }),
      encodeMessage({
        type: MessageType.SealedHello,
        docId: DOC,
        token: 'x',
        proof: new Uint8Array(32),
        afterSeq: 0,
      }),
    ];
    const frames: Uint8Array[] = [];
    for (let i = 0; i < 500; i++) {
      const kind = random();
      if (kind < 0.3) {
        frames.push(Uint8Array.from(bytes(pick(64))));
      } else if (kind < 0.8) {
        frames.push(Uint8Array.of(1, pick(16), ...bytes(pick(48))));
      } else {
        // A valid frame with a few bytes changed, cut short or extended.
        const frame = [...valid[pick(valid.length)]!];
        for (let flips = 1 + pick(3); flips > 0; flips--)
          frame[2 + pick(frame.length - 2)] = pick(256);
        if (random() < 0.3) frame.length = 2 + pick(frame.length - 2);
        if (random() < 0.3) frame.push(...bytes(1 + pick(8)));
        frames.push(Uint8Array.from(frame));
      }
    }

    const before = await relay.storage.lastSeq(DOC);
    const outcomes = new Map<string, number>();
    const allowed = [
      ErrorCode.BadMessage,
      ErrorCode.Unauthorized,
      ErrorCode.UnsupportedVersion,
      ErrorCode.TooLarge,
      ErrorCode.Overloaded,
    ].map(closeCode);
    for (let start = 0; start < frames.length; start += 50) {
      await Promise.all(
        frames.slice(start, start + 50).map(async (frame, offset) => {
          const raw = await rawClient(relay, DOC);
          raw.send(frame);
          let code = await Promise.race([raw.closed(), sleep(250).then(() => undefined)]);
          if (code === undefined && raw.of(MessageType.Error).length > 0) {
            // Refused, and the close is still on its way.
            code = await withTimeout(raw.closed(), 3_000, `close of case ${start + offset}`);
          }
          const label = code === undefined ? 'open' : String(code);
          outcomes.set(label, (outcomes.get(label) ?? 0) + 1);
          if (code === undefined) {
            // Still open: an unfinished chunk transfer, or a member whose Hello went through.
            // Nothing else may have been answered.
            const types = raw.received.map((message) => message.type);
            expect(
              types.every((type) => type === MessageType.Diff),
              `case ${start + offset}`,
            ).toBe(true);
            raw.ws.terminate();
          } else {
            expect(
              allowed,
              `case ${start + offset}: ${Buffer.from(frame).toString('hex')}`,
            ).toContain(code);
          }
        }),
      );
    }
    expect(outcomes.get(String(closeCode(ErrorCode.BadMessage)))).toBeGreaterThan(200);
    expect(await relay.storage.lastSeq(DOC)).toBe(before);
    await until(async () => (await relay.health()).clients === 2);
    await pair.check();
  });
});

describe('relay under oversized and chunked messages', () => {
  const DOC = 'size-room';
  let relay: Relay;
  let pair: Awaited<ReturnType<typeof honestPair>>;

  beforeAll(async () => {
    relay = await startRelay();
    pair = await honestPair(relay, DOC);
  });
  afterAll(async () => {
    await pair.destroy();
    await relay.close();
  });

  const chunk = (transferId: number, index: number, total: number, size: number) =>
    encodeMessage({
      type: MessageType.Chunk,
      transferId,
      index,
      total,
      bytes: new Uint8Array(size).fill(7),
    });

  it('closes a connection whose frame is over the size limit', async () => {
    const raw = await rawClient(relay, DOC);
    raw.send(new Uint8Array(MAX_PAYLOAD + 1));
    expect(await raw.closed()).toBe(1009);
    await pair.check();
  });

  it('refuses chunk transfers that are out of order, reused, empty or inconsistent', async () => {
    const cases: Array<[string, Uint8Array[], ErrorCode]> = [
      ['a transfer that starts at slice 1', [chunk(1, 1, 3, 10)], ErrorCode.BadMessage],
      ['a skipped slice', [chunk(1, 0, 3, 10), chunk(1, 2, 3, 10)], ErrorCode.BadMessage],
      [
        'a transfer id reused from slice 0',
        [chunk(1, 0, 3, 10), chunk(1, 0, 3, 10)],
        ErrorCode.BadMessage,
      ],
      ['a total that changes', [chunk(1, 0, 3, 10), chunk(1, 1, 4, 10)], ErrorCode.BadMessage],
      ['an empty slice', [chunk(1, 0, 2, 0)], ErrorCode.BadMessage],
      ['an index past the total', [chunk(1, 3, 3, 10)], ErrorCode.BadMessage],
      ['a total of zero', [chunk(1, 0, 0, 10)], ErrorCode.BadMessage],
      ['more than 4096 slices', [chunk(1, 0, 4097, 10)], ErrorCode.TooLarge],
      [
        'a chunk inside a chunk',
        [
          encodeMessage({
            type: MessageType.Chunk,
            transferId: 2,
            index: 0,
            total: 1,
            bytes: chunk(3, 0, 1, 4),
          }),
        ],
        ErrorCode.BadMessage,
      ],
      [
        'a reassembled frame that is not a message',
        [chunk(4, 0, 2, 10), chunk(4, 1, 2, 10)],
        ErrorCode.UnsupportedVersion,
      ],
    ];
    await Promise.all(
      cases.map(async ([what, frames, expected]) => {
        const raw = await rawClient(relay, DOC);
        await raw.hello();
        for (const frame of frames) raw.send(frame);
        await raw.rejectedWith(expected, what);
      }),
    );
    await pair.check();
  });

  it('bounds what unfinished and oversized transfers may hold', async () => {
    const slice = 60 * 1024;
    // One transfer past the message limit: refused once its slices add up to more than it.
    const long = await rawClient(relay, DOC);
    await long.hello();
    for (let index = 0; index < 10 && long.closeCode === undefined; index++) {
      long.send(chunk(1, index, 10, slice));
      await sleep(5);
    }
    await long.rejectedWith(ErrorCode.TooLarge, 'one transfer over the limit');

    // Several unfinished transfers whose slices together pass the limit.
    const many = await rawClient(relay, DOC);
    await many.hello();
    for (let transfer = 1; transfer <= 4 && many.closeCode === undefined; transfer++) {
      // Each transfer stays under the limit (two of its three slices of 40 KiB arrive).
      many.send(chunk(transfer, 0, 3, 40 * 1024));
      many.send(chunk(transfer, 1, 3, 40 * 1024));
      await sleep(5);
    }
    await many.rejectedWith(ErrorCode.TooLarge, 'transfers together over the limit');

    // Transfers that never complete: at most four at once.
    const stalled = await rawClient(relay, DOC);
    await stalled.hello();
    for (let transfer = 1; transfer <= 4; transfer++) stalled.send(chunk(transfer, 0, 3, 1024));
    await sleep(100);
    expect(stalled.closeCode).toBeUndefined();
    stalled.send(chunk(5, 0, 3, 1024));
    await stalled.rejectedWith(ErrorCode.Overloaded, 'a fifth unfinished transfer');

    // A connection that never says Hello cannot park a transfer past the handshake deadline.
    const silent = await rawClient(relay, DOC);
    silent.send(chunk(1, 0, 3, 1024));
    await silent.rejectedWith(ErrorCode.HandshakeTimeout, 'unfinished transfer without Hello');

    const rejected = await relay.rejections();
    expect(rejected.get('too_large')).toBeGreaterThanOrEqual(2);
    expect(rejected.get('overloaded')).toBeGreaterThanOrEqual(1);
    await until(async () => (await relay.health()).clients === 2);
    await pair.check();
  });
});

describe('relay under abusive presence', () => {
  const DOC = 'presence-room';
  let relay: Relay;
  let pair: Awaited<ReturnType<typeof honestPair>>;

  beforeAll(async () => {
    relay = await startRelay();
    pair = await honestPair(relay, DOC);
    pair.a.provider.awareness.setLocalStateField('user', { name: 'Ada', color: '#3b82f6' });
    await until(() => pair.b.provider.awareness.getStates().has(pair.a.doc.clientID));
  });
  afterAll(async () => {
    await pair.destroy();
    await relay.close();
  });

  it('refuses presence over the size and entry limits', async () => {
    const big = JSON.stringify({ user: { name: 'x'.repeat(5_000) } });
    const cases: Array<[string, Uint8Array, ErrorCode]> = [
      ['a state over 4 KiB', awareness([[900_001, 1, big]]), ErrorCode.TooLarge],
      [
        'a message over the size limit',
        awareness([[900_002, 1, JSON.stringify({ pad: 'y'.repeat(20_000) })]]),
        ErrorCode.TooLarge,
      ],
      [
        'five entries',
        awareness([1, 2, 3, 4, 5].map((n): Entry => [900_010 + n, 1, '{}'])),
        ErrorCode.TooLarge,
      ],
      ['a state that is not JSON', awareness([[900_003, 1, '{nope']]), ErrorCode.BadMessage],
      ['a state that is an array', awareness([[900_004, 1, '[1,2]']]), ErrorCode.BadMessage],
      [
        'trailing bytes',
        Uint8Array.of(...awareness([[900_005, 1, '{}']]), 9),
        ErrorCode.BadMessage,
      ],
    ];
    await Promise.all(
      cases.map(async ([what, update, expected]) => {
        const raw = await rawClient(relay, DOC);
        await raw.hello();
        raw.send({ type: MessageType.Awareness, update });
        await raw.rejectedWith(expected, what);
      }),
    );
    expect(pair.b.provider.awareness.getStates().size).toBe(2);
    await pair.check();
  });

  it('throttles a fast sender and still delivers its final state', async () => {
    const ID = 900_100;
    const raw = await rawClient(relay, DOC);
    await raw.hello();
    let seen = 0;
    const observe = ({ added, updated }: { added: number[]; updated: number[] }) => {
      if ([...added, ...updated].includes(ID)) seen++;
    };
    pair.b.provider.awareness.on('update', observe);
    const before = (await relay.rejections()).get('awareness_throttled') ?? 0;
    // As fast as the relay reads them, but in bursts small enough for its inbound queue.
    for (let clock = 1; clock <= 150; clock++) {
      raw.send({
        type: MessageType.Awareness,
        update: awareness([[ID, clock, JSON.stringify({ n: clock })]]),
      });
      if (clock % 15 === 0) await sleep(1);
    }
    await until(() => (pair.b.provider.awareness.getStates().get(ID) as { n?: number })?.n === 150);
    pair.b.provider.awareness.off('update', observe);
    // A burst of 30, then 15 per second, coalesced: far fewer than 150 reach the room.
    expect(seen).toBeLessThanOrEqual(40);
    expect((await relay.rejections()).get('awareness_throttled')! - before).toBeGreaterThan(50);
    expect(raw.closeCode).toBeUndefined();
    raw.ws.close();
    await pair.check();
  });

  it('disconnects a sender that floods more messages than the relay queues', async () => {
    const raw = await rawClient(relay, DOC);
    await raw.hello();
    // Back to back in one tick: the frames arrive faster than the relay handles them.
    for (let clock = 1; clock <= 200; clock++) {
      raw.send({
        type: MessageType.Awareness,
        update: awareness([[900_150, clock, JSON.stringify({ n: clock })]]),
      });
    }
    await raw.rejectedWith(ErrorCode.Overloaded, 'awareness flood');
    await pair.check();
  });

  it('ignores presence for client ids another connection owns', async () => {
    const victim = pair.a.doc.clientID;
    const clock = pair.a.provider.awareness.meta.get(victim)!.clock;
    const before = (await relay.rejections()).get('awareness_not_owned') ?? 0;
    const raw = await rawClient(relay, DOC);
    await raw.hello();
    raw.send({
      type: MessageType.Awareness,
      update: awareness([[victim, clock + 10, JSON.stringify({ user: { name: 'Mallory' } })]]),
    });
    raw.send({ type: MessageType.Awareness, update: awareness([[victim, clock + 11, 'null']]) });
    // Both the overwrite and the withdrawal for a foreign id are dropped, not answered.
    await until(async () => ((await relay.rejections()).get('awareness_not_owned') ?? 0) > before);
    await sleep(100);
    const state = pair.b.provider.awareness.getStates().get(victim) as { user?: { name: string } };
    expect(state?.user?.name).toBe('Ada');
    expect(raw.closeCode).toBeUndefined();
    raw.ws.close();
    await pair.check();
  });
});

describe('relay access control', () => {
  const DOC = 'access-room';
  let relay: Relay;
  let pair: Awaited<ReturnType<typeof honestPair>>;

  beforeAll(async () => {
    relay = await startRelay();
    pair = await honestPair(relay, DOC);
  });
  afterAll(async () => {
    await pair.destroy();
    await relay.close();
  });

  it('refuses a Hello without a valid token for this document', async () => {
    const good = token(DOC);
    const [payload, signature] = good.split('.') as [string, string];
    const foreignPayload = issueRoomToken(SECRET, 'other-doc', 60).token.split('.')[0]!;
    const flipped = signature.slice(0, -1) + (signature.endsWith('A') ? 'B' : 'A');
    const tokens: Array<[string, string]> = [
      ['no token', ''],
      ['an expired token', issueRoomToken(SECRET, DOC, 60, Date.now() - 3_600_000).token],
      ['a token for another document', token('other-doc')],
      ['a token signed with another secret', issueRoomToken('y'.repeat(48), DOC, 60).token],
      ['a payload swapped under a valid signature', `${foreignPayload}.${signature}`],
      ['a flipped signature character', `${payload}.${flipped}`],
      ['a missing signature', `${payload}.`],
      ['three parts', `${good}.extra`],
      ['an oversized token', `${payload}.${'A'.repeat(2_000)}`],
    ];
    const roomsBefore = (await relay.health()).rooms;
    await Promise.all(
      tokens.map(async ([what, value]) => {
        const raw = await rawClient(relay, DOC);
        raw.send({
          type: MessageType.Hello,
          docId: DOC,
          token: value,
          stateVector: Uint8Array.of(0),
        });
        await raw.rejectedWith(ErrorCode.Unauthorized, what);
      }),
    );
    // Unauthorized Hellos to many documents load no rooms.
    await Promise.all(
      Array.from({ length: 30 }, async (_, i) => {
        const docId = `stranger-${i}`;
        const raw = await rawClient(relay, docId);
        raw.send({ type: MessageType.Hello, docId, token: good, stateVector: Uint8Array.of(0) });
        await raw.rejectedWith(ErrorCode.Unauthorized, docId);
      }),
    );
    expect((await relay.health()).rooms).toBe(roomsBefore);
    expect((await relay.rejections()).get('unauthorized')).toBe(tokens.length + 30);
    await pair.check();
  });

  it('issues tokens only to allowed origins and refuses odd ones', async () => {
    const post = (origin?: string) =>
      fetch(`http://127.0.0.1:${relay.port}/token`, {
        method: 'POST',
        headers: origin === undefined ? {} : { origin },
        body: JSON.stringify({ docId: DOC }),
      });
    expect((await post(ORIGIN)).status).toBe(200);
    for (const origin of [
      undefined,
      'null',
      '',
      'http://app.test.evil.test',
      'http://APP.TEST',
      'http://app.test/',
      'https://app.test',
      'http://app.test:80',
    ]) {
      expect((await post(origin)).status, `origin ${String(origin)}`).toBe(403);
    }
    for (const origin of ['null', 'http://evil.test', 'http://app.test.evil.test']) {
      const ws = new WebSocket(`ws://127.0.0.1:${relay.port}/rooms/${DOC}`, { origin });
      const [error] = (await once(ws, 'error')) as [Error];
      expect(error.message, origin).toMatch(/403/);
    }
    await pair.check();
  });
});

describe('relay with end-to-end encrypted rooms under attack', () => {
  const SEALED = 'sealed-room';
  const PLAIN = 'plain-room';
  const secret = generateSecret();
  let relay: Relay;
  let sealed: Awaited<ReturnType<typeof honestPair>>;
  let plain: Awaited<ReturnType<typeof honestPair>>;
  let cipher: DocumentCipher;

  beforeAll(async () => {
    relay = await startRelay();
    cipher = await DocumentCipher.create(SEALED, secret);
    sealed = await honestPair(relay, SEALED, secret);
    sealed.a.text.insert(0, `${MARKER} `);
    await sealed.check();
    plain = await honestPair(relay, PLAIN);
    await plain.check();
  });
  afterAll(async () => {
    await Promise.all([sealed.destroy(), plain.destroy()]);
    await relay.close();
  });

  /** Every stored byte of the sealed room, with the plaintext marker nowhere in it. */
  async function expectOnlyCiphertext() {
    const stored = [
      ...(await relay.storage.readUpdates(SEALED, 0)).updates.map(({ bytes }) => bytes),
      ...[await relay.storage.latestSnapshot(SEALED)].flatMap((s) => (s ? [s.bytes] : [])),
    ];
    expect(stored.length).toBeGreaterThan(0);
    for (const bytes of stored) {
      expect(Buffer.from(bytes).includes(MARKER)).toBe(false);
      expect(Buffer.from(bytes).includes('a1 ')).toBe(false);
    }
  }

  async function sealedMember() {
    const raw = await rawClient(relay, SEALED);
    await raw.sealedHello(cipher.proof);
    await raw.waitFor(MessageType.SealedDiff);
    return raw;
  }

  it('refuses plain, wrong-key and malformed handshakes to a sealed room', async () => {
    const key = await relay.storage.roomKey(SEALED);
    expect(key?.epoch).toBe(0);
    const other = await DocumentCipher.create(SEALED, generateSecret());

    const plainHello = await rawClient(relay, SEALED);
    await plainHello.hello().catch(() => undefined);
    await plainHello.rejectedWith(ErrorCode.KeyRequired, 'plain Hello to a sealed room');

    const wrongKey = await rawClient(relay, SEALED);
    await wrongKey.sealedHello(other.proof);
    await wrongKey.rejectedWith(ErrorCode.KeyRejected, 'wrong access proof');

    const shortProof = await rawClient(relay, SEALED);
    await shortProof.sealedHello(new Uint8Array(31));
    await shortProof.rejectedWith(ErrorCode.BadMessage, 'short access proof');

    const noToken = await rawClient(relay, SEALED);
    noToken.send({
      type: MessageType.SealedHello,
      docId: SEALED,
      token: '',
      proof: cipher.proof,
      afterSeq: 0,
    });
    await noToken.rejectedWith(ErrorCode.Unauthorized, 'sealed Hello without token');

    // The room still has the key it was claimed with.
    const after = await relay.storage.roomKey(SEALED);
    expect(after?.epoch).toBe(0);
    expect(Buffer.from(after!.verifier).equals(Buffer.from(key!.verifier))).toBe(true);
    await expectOnlyCiphertext();
    await sealed.check();
  });

  it('refuses to claim or downgrade a room', async () => {
    // A sealed Hello to a room that already holds plain data cannot claim it.
    const claim = await rawClient(relay, PLAIN);
    await claim.sealedHello(cipher.proof);
    await claim.rejectedWith(ErrorCode.PlainRoom, 'claim a plain room with data');
    expect(await relay.storage.roomKey(PLAIN)).toBeUndefined();

    // A sealed member cannot switch its session to plain, nor send plain data or presence.
    const downgrades: Array<[string, Message]> = [
      [
        'a plain Hello on a sealed session',
        {
          type: MessageType.Hello,
          docId: SEALED,
          token: token(SEALED),
          stateVector: Uint8Array.of(0),
        },
      ],

      [
        'a plain presence state',
        { type: MessageType.Awareness, update: awareness([[900_200, 1, '{"user":{"name":"x"}}']]) },
      ],
    ];
    for (const [what, message] of downgrades) {
      const raw = await sealedMember();
      raw.send(message);
      await raw.rejectedWith(ErrorCode.BadMessage, what);
    }
    // A plain Yjs update with one client and one struct starts like an update envelope; its
    // "epoch" is the client id, not the room's, so the relay refuses the key and stores nothing.
    const stored = (await relay.storage.readUpdates(SEALED, 0)).updates.length;
    const plainWriter = await sealedMember();
    plainWriter.send({ type: MessageType.Update, ref: 1, update: plainUpdate() });
    await plainWriter.rejectedWith(ErrorCode.KeyRejected, 'a plain Yjs update');
    expect((await relay.storage.readUpdates(SEALED, 0)).updates.length).toBe(stored);
    // A plain member of a plain room cannot send the sealed-only messages.
    for (const type of [MessageType.Rotate, MessageType.SealedSnapshot] as const) {
      const raw = await rawClient(relay, PLAIN);
      await raw.hello();
      raw.send(
        type === MessageType.Rotate
          ? {
              type,
              ref: 1,
              epoch: 1,
              verifier: new Uint8Array(32),
              uptoSeq: 0,
              snapshot: await cipher.sealSnapshot(1, 0, Uint8Array.of(0, 0)),
            }
          : {
              type,
              ref: 1,
              uptoSeq: 1,
              baseSeq: 0,
              baseDigest: new Uint8Array(),
              snapshot: await cipher.sealSnapshot(0, 1, Uint8Array.of(0, 0)),
            },
      );
      await raw.rejectedWith(ErrorCode.BadMessage, `type ${type} from a plain session`);
    }
    // Nor can a connection that never said Hello.
    const early = await rawClient(relay, SEALED);
    early.send({
      type: MessageType.SealedSnapshot,
      ref: 1,
      uptoSeq: 1,
      baseSeq: 0,
      baseDigest: new Uint8Array(),
      snapshot: await cipher.sealSnapshot(0, 1, Uint8Array.of(0, 0)),
    });
    await early.rejectedWith(ErrorCode.BadMessage, 'snapshot before Hello');

    expect((await relay.storage.roomKey(SEALED))?.epoch).toBe(0);
    await expectOnlyCiphertext();
    await Promise.all([sealed.check(), plain.check()]);
  });

  it('answers stale rotations and snapshots without applying them', async () => {
    const raw = await sealedMember();
    const lastSeq = await relay.storage.lastSeq(SEALED);
    const stored = (await relay.storage.readUpdates(SEALED, 0)).updates.length;
    const empty = Y.encodeStateAsUpdate(new Y.Doc());
    const attempts: Message[] = [
      // Same epoch instead of the next one.
      {
        type: MessageType.Rotate,
        ref: 1,
        epoch: 0,
        verifier: new Uint8Array(32),
        uptoSeq: lastSeq,
        snapshot: await cipher.sealSnapshot(0, lastSeq, empty),
      },
      // Next epoch, but a snapshot that does not cover the log.
      {
        type: MessageType.Rotate,
        ref: 2,
        epoch: 1,
        verifier: new Uint8Array(32),
        uptoSeq: lastSeq + 5,
        snapshot: await cipher.sealSnapshot(1, lastSeq + 5, empty),
      },
      // A snapshot sealed under an epoch the room never had.
      {
        type: MessageType.SealedSnapshot,
        ref: 3,
        uptoSeq: lastSeq,
        baseSeq: 0,
        baseDigest: new Uint8Array(),
        snapshot: await cipher.sealSnapshot(7, lastSeq, empty),
      },
      // A snapshot naming a base the room does not have.
      {
        type: MessageType.SealedSnapshot,
        ref: 4,
        uptoSeq: lastSeq,
        baseSeq: 1,
        baseDigest: new Uint8Array(32),
        snapshot: await cipher.sealSnapshot(0, lastSeq, empty),
      },
      // A snapshot past the end of the log.
      {
        type: MessageType.SealedSnapshot,
        ref: 5,
        uptoSeq: lastSeq + 1,
        baseSeq: 0,
        baseDigest: new Uint8Array(),
        snapshot: await cipher.sealSnapshot(0, lastSeq + 1, empty),
      },
      // A well-formed snapshot that covers too few updates to be worth storing.
      {
        type: MessageType.SealedSnapshot,
        ref: 6,
        uptoSeq: lastSeq,
        baseSeq: 0,
        baseDigest: new Uint8Array(),
        snapshot: await cipher.sealSnapshot(0, lastSeq, empty),
      },
    ];
    for (const attempt of attempts) raw.send(attempt);
    await raw.waitFor(MessageType.SealedAck, attempts.length);
    const acks = raw.of(MessageType.SealedAck) as SealedAckMessage[];
    expect(acks.map(({ ref, status }) => [ref, status])).toEqual([
      ...[1, 2, 3, 4, 5].map((ref) => [ref, AckStatus.Stale]),
      [6, AckStatus.Refused],
    ]);
    expect(raw.closeCode).toBeUndefined();
    expect((await relay.storage.roomKey(SEALED))?.epoch).toBe(0);
    expect(await relay.storage.latestSnapshot(SEALED)).toBeUndefined();
    expect((await relay.storage.readUpdates(SEALED, 0)).updates.length).toBe(stored);

    // An update sealed under another epoch ends the session.
    raw.send({
      type: MessageType.Update,
      ref: 7,
      update: await cipher.sealUpdate(3, new Uint8Array(16), 1, empty),
    });
    await raw.rejectedWith(ErrorCode.KeyRejected, 'update under another epoch');
    await expectOnlyCiphertext();
    await sealed.check();
  });

  it('refuses malformed envelopes', async () => {
    const random = prng(0xe2e);
    const empty = Y.encodeStateAsUpdate(new Y.Doc());
    const update = await cipher.sealUpdate(0, new Uint8Array(16), 1, empty);
    const cases: Array<[string, Message]> = [
      [
        'random bytes as an update',
        {
          type: MessageType.Update,
          ref: 1,
          update: Uint8Array.from({ length: 64 }, () => Math.floor(random() * 256)),
        },
      ],
      [
        'an envelope cut below its minimum',
        { type: MessageType.Update, ref: 1, update: update.subarray(0, 20) },
      ],
      [
        'an unknown envelope version',
        { type: MessageType.Update, ref: 1, update: withByte(update, 0, 9) },
      ],
      [
        'an unknown envelope kind',
        { type: MessageType.Update, ref: 1, update: withByte(update, 1, 9) },
      ],
      [
        'a snapshot envelope as an update',
        { type: MessageType.Update, ref: 1, update: await cipher.sealSnapshot(0, 1, empty) },
      ],
      [
        'an update envelope as a snapshot',
        {
          type: MessageType.SealedSnapshot,
          ref: 1,
          uptoSeq: 1,
          baseSeq: 0,
          baseDigest: new Uint8Array(),
          snapshot: update,
        },
      ],
      [
        'an update envelope as a rotation',
        {
          type: MessageType.Rotate,
          ref: 1,
          epoch: 1,
          verifier: new Uint8Array(32),
          uptoSeq: 0,
          snapshot: update,
        },
      ],
      [
        'a short rotation verifier',
        {
          type: MessageType.Rotate,
          ref: 1,
          epoch: 1,
          verifier: new Uint8Array(5),
          uptoSeq: 0,
          snapshot: await cipher.sealSnapshot(1, 0, empty),
        },
      ],
    ];
    const stored = (await relay.storage.readUpdates(SEALED, 0)).updates.length;
    await Promise.all(
      cases.map(async ([what, message]) => {
        const raw = await sealedMember();
        raw.send(message);
        await raw.rejectedWith(ErrorCode.BadMessage, what);
      }),
    );
    // A base digest of the wrong length does not even decode.
    const raw = await sealedMember();
    raw.send(Uint8Array.of(1, MessageType.SealedSnapshot, 1, 1, 0, 5, 1, 2, 3, 4, 5, 0));
    await raw.rejectedWith(ErrorCode.BadMessage, 'a five-byte base digest');

    expect((await relay.storage.readUpdates(SEALED, 0)).updates.length).toBe(stored);
    expect((await relay.storage.roomKey(SEALED))?.epoch).toBe(0);
    await expectOnlyCiphertext();
    await sealed.check();
    // The honest members never saw anything they could not open.
    expect(sealed.a.provider.undecryptable + sealed.b.provider.undecryptable).toBe(0);
  });
});

type Entry = [clientId: number, clock: number, json: string];

/** A y-protocols awareness update, encoded by hand so it can be anything. */
function awareness(entries: Entry[]): Uint8Array {
  const out = [...varUint(entries.length)];
  for (const [id, clock, json] of entries) {
    const bytes = new TextEncoder().encode(json);
    out.push(...varUint(id), ...varUint(clock), ...varUint(bytes.length), ...bytes);
  }
  return Uint8Array.from(out);
}

function plainUpdate(): Uint8Array {
  const doc = new Y.Doc();
  doc.clientID = 4242;
  doc.getText('t').insert(0, MARKER);
  return Y.encodeStateAsUpdate(doc);
}

function varUint(value: number): number[] {
  const out: number[] = [];
  while (value > 127) {
    out.push((value % 128) | 128);
    value = Math.floor(value / 128);
  }
  out.push(value);
  return out;
}

function withByte(bytes: Uint8Array, index: number, value: number): Uint8Array {
  const copy = bytes.slice();
  copy[index] = value;
  return copy;
}

/** Small deterministic PRNG (mulberry32), so a failing case can be replayed from its seed. */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await sleep(10);
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
