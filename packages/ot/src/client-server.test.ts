import { describe, expect, it } from 'vitest';
import { OtClient } from './client.js';
import { CodecError, decodeMessage, encodeMessage, OtMessageType } from './codec.js';
import { apply, deleteAt, insertAt, OperationError, type Operation } from './operation.js';
import { OtServer } from './server.js';

interface Submitted {
  revision: number;
  seq: number;
  op: Operation;
}

function setup(document: string) {
  const server = new OtServer(document);
  const outbox = new Map<string, Submitted[]>();
  const client = (site: string) => {
    outbox.set(site, []);
    const c = new OtClient({
      site,
      document,
      session: 1,
      submit: (revision, seq, op) => outbox.get(site)!.push({ revision, seq, op }),
    });
    c.connect();
    return c;
  };
  /** Delivers the oldest submitted op of `from` to the server and the result to everyone. */
  const deliver = (from: OtClient, others: OtClient[]) => {
    const msg = outbox.get(from.site)!.shift();
    if (!msg) throw new Error('nothing to deliver');
    const result = server.receive(from.site, from.session, msg.revision, msg.seq, msg.op);
    if (result.kind !== 'applied') return result;
    from.acknowledge(result.revision, msg.seq);
    for (const other of others) {
      other.applyRemote(result.revision, from.site, from.session, msg.seq, result.op);
    }
    return result;
  };
  return { server, client, deliver, outbox };
}

describe('codec', () => {
  it('round-trips every message type', () => {
    const op = deleteAt(10, 2, 3);
    const messages = [
      { type: OtMessageType.Hello, site: 'ä', session: 2 ** 32 - 1, revision: 300 },
      { type: OtMessageType.Submit, revision: 1, seq: 2, op: insertAt(3, 1, 'héllo') },
      { type: OtMessageType.Welcome, revision: 0 },
      { type: OtMessageType.Broadcast, revision: 7, site: 'B', session: 3, seq: 9, op },
      { type: OtMessageType.Ack, revision: 2 ** 40, seq: 0 },
    ] as const;
    for (const message of messages) {
      expect(decodeMessage(encodeMessage(message))).toEqual(message);
    }
    expect(encodeMessage({ type: OtMessageType.Ack, revision: 5, seq: 1 })).toEqual(
      Uint8Array.from([1, 4, 5, 1]),
    );
  });

  it('keeps byte-order marks and lone surrogates intact', () => {
    for (const text of ['\uFEFFa', '\uD83D', '\uDE00x', 'a\uD83D\uDE00b', '\u0000']) {
      const op = insertAt(0, 0, text);
      const message = { type: OtMessageType.Submit, revision: 0, seq: 0, op } as const;
      const decoded = decodeMessage(encodeMessage(message));
      expect(decoded).toEqual(message);
      expect(decoded.type === OtMessageType.Submit && apply('', decoded.op)).toBe(text);
    }
  });

  it('rejects malformed frames', () => {
    expect(() => decodeMessage(Uint8Array.from([2, 0]))).toThrow(CodecError);
    expect(() => decodeMessage(Uint8Array.from([1, 9]))).toThrow(CodecError);
    expect(() => decodeMessage(Uint8Array.from([1, 4, 5]))).toThrow(CodecError);
    expect(() => decodeMessage(Uint8Array.from([1, 4, 5, 1, 0]))).toThrow(CodecError);
  });
});

describe('OtServer and OtClient', () => {
  it('transforms concurrent inserts at the same position by site id', () => {
    const { server, client, deliver } = setup('ab');
    const a = client('A');
    const b = client('B');
    a.applyLocal(insertAt(2, 1, 'X'));
    b.applyLocal(insertAt(2, 1, 'Y'));
    deliver(b, [a]);
    const result = deliver(a, [b]);
    expect(result).toMatchObject({ kind: 'applied', transforms: 1 });
    expect(server.document).toBe('aXYb');
    expect(a.document).toBe('aXYb');
    expect(b.document).toBe('aXYb');
    expect(server.transforms).toBe(1);
    expect(a.transforms).toBe(1);
  });

  it('buffers edits while one is in flight and sends the composition after the ack', () => {
    const { server, client, deliver, outbox } = setup('');
    const a = client('A');
    const b = client('B');
    a.applyLocal(insertAt(0, 0, 'h'));
    a.applyLocal(insertAt(1, 1, 'i'));
    a.applyLocal(insertAt(2, 2, '!'));
    expect(a.state.kind).toBe('awaiting-with-buffer');
    expect(outbox.get('A')).toHaveLength(1);
    b.applyLocal(insertAt(0, 0, '>'));
    deliver(b, [a]);
    expect(a.transforms).toBe(2);
    deliver(a, [b]);
    expect(outbox.get('A')).toHaveLength(1);
    deliver(a, [b]);
    expect(a.state.kind).toBe('synchronized');
    // Both inserted at 0 concurrently; site A sorts first.
    expect(server.document).toBe('hi!>');
    expect(a.document).toBe(server.document);
    expect(b.document).toBe(server.document);
  });

  it('ignores a duplicate submission', () => {
    const server = new OtServer('x');
    const op = insertAt(1, 1, 'y');
    expect(server.receive('A', 1, 0, 0, op).kind).toBe('applied');
    expect(server.receive('A', 1, 0, 0, op)).toEqual({ kind: 'duplicate', revision: 1 });
    expect(server.document).toBe('xy');
  });

  it('accepts a recreated client whose sequence numbers start again', () => {
    const server = new OtServer('');
    expect(server.receive('A', 1, 0, 0, insertAt(0, 0, 'a')).kind).toBe('applied');
    expect(server.receive('A', 1, 1, 1, insertAt(1, 1, 'b')).kind).toBe('applied');
    // Site A restarts from saved state: a new instance gets a new session.
    const restored = new OtClient({ site: 'A', document: 'ab', revision: 2, submit: () => {} });
    expect(restored.session).not.toBe(1);
    const result = server.receive('A', restored.session, 2, 0, insertAt(2, 2, 'c'));
    expect(result.kind).toBe('applied');
    expect(server.document).toBe('abc');
  });

  it('keeps its own copy of accepted operations', () => {
    const server = new OtServer('x');
    const op = insertAt(1, 1, 'y');
    server.receive('A', 1, 0, 0, op);
    (op.components[1] as { insert: string }).insert = 'zzz';
    expect(server.history[0]!.op.components[1]).toEqual({ insert: 'y' });
    expect(Object.isFrozen(server.history[0]!.op.components[1])).toBe(true);
    expect(server.document).toBe('xy');
  });

  it('leaves the client unchanged when a remote operation does not apply', () => {
    const { client } = setup('abc');
    const a = client('A');
    a.applyLocal(insertAt(3, 0, '>'));
    expect(() => a.applyRemote(1, 'B', 1, 0, insertAt(5, 0, 'bad'))).toThrow(OperationError);
    expect(a.revision).toBe(0);
    expect(a.document).toBe('>abc');
    expect(a.transforms).toBe(0);
    a.applyRemote(1, 'B', 1, 0, insertAt(3, 3, '!'));
    expect(a.revision).toBe(1);
    expect(a.document).toBe('>abc!');
  });

  it('rejects unknown revisions', () => {
    const server = new OtServer('x');
    expect(() => server.receive('A', 1, 1, 0, insertAt(1, 0, 'y'))).toThrow();
  });

  it('treats its own operation in the catch-up as the acknowledgement', () => {
    const { server, client } = setup('abc');
    const a = client('A');
    a.applyLocal(deleteAt(3, 0, 1));
    a.disconnect();
    a.applyLocal(insertAt(2, 2, 'd'));
    server.receive('A', a.session, 0, 0, deleteAt(3, 0, 1));
    const catchUp = server.since(a.revision);
    for (const [i, entry] of catchUp.entries()) {
      expect(a.applyRemote(i + 1, entry.site, entry.session, entry.seq, entry.op)).toBe('ack');
    }
    expect(a.state.kind).toBe('awaiting-confirm');
  });
});
