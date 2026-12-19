import { CONTENT_FIELD } from '@mergeline/editor';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { writeBlocks } from './content';
import { canonicalState, hash64, stateHash, verdict, type ReplicaState } from './convergence';

function replica(clientID: number): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  return doc;
}

const exchange = (a: Y.Doc, b: Y.Doc) => {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)));
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)));
};

const paragraphText = (doc: Y.Doc) =>
  (doc.getXmlFragment(CONTENT_FIELD).get(1) as Y.XmlElement).get(0) as Y.XmlText;

describe('hash64', () => {
  it('is stable and 16 hex digits long', () => {
    expect(hash64('')).toBe('cbf29ce484222325');
    expect(hash64('a')).toBe('af63dc4c8601ec8c');
    expect(hash64('Mergeline')).toMatch(/^[0-9a-f]{16}$/);
    expect(hash64('Mergeline')).toBe(hash64('Mergeline'));
    expect(hash64('Mergeline')).not.toBe(hash64('Mergeline.'));
  });
});

describe('stateHash', () => {
  it('is equal for replicas that saw the same edits in a different order', () => {
    const a = replica(1);
    writeBlocks(a, [
      { kind: 'heading', text: 'Release checklist' },
      { kind: 'paragraph', text: 'Ship the release on Friday.' },
    ]);
    const b = replica(2);
    const c = replica(3);
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    Y.applyUpdate(c, Y.encodeStateAsUpdate(a));

    paragraphText(a).insert(9, 'signed ');
    paragraphText(b).insert(9, 'tested ');
    paragraphText(c).delete(17, 3);
    expect(new Set([a, b, c].map(stateHash)).size).toBe(3);

    // Different delivery orders.
    exchange(a, b);
    exchange(b, c);
    exchange(c, a);
    exchange(a, b);

    expect(stateHash(a)).toBe(stateHash(b));
    expect(stateHash(b)).toBe(stateHash(c));
    expect(paragraphText(a).toString()).toBe('Ship the signed tested release Friday.');
  });

  it('includes the state vector, not just the visible text', () => {
    const a = replica(1);
    const b = replica(2);
    a.getXmlFragment(CONTENT_FIELD).insert(0, [new Y.XmlText('x')]);
    a.getXmlFragment(CONTENT_FIELD).delete(0, 1);
    expect(a.getXmlFragment(CONTENT_FIELD).toJSON()).toBe(b.getXmlFragment(CONTENT_FIELD).toJSON());
    expect(canonicalState(a)).not.toBe(canonicalState(b));
    expect(stateHash(a)).not.toBe(stateHash(b));
  });
});

describe('canonicalState', () => {
  it('tells apart replicas that deleted different copies of a repeated character', () => {
    const a = replica(1);
    a.getXmlFragment(CONTENT_FIELD).insert(0, [new Y.XmlText('aa')]);
    const b = replica(2);
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    const textOf = (doc: Y.Doc) => doc.getXmlFragment(CONTENT_FIELD).get(0) as Y.XmlText;
    textOf(a).delete(0, 1);
    textOf(b).delete(1, 1);

    // Same visible text, same state vector, different deletions.
    expect(textOf(a).toString()).toBe(textOf(b).toString());
    expect(Y.encodeStateVector(a)).toEqual(Y.encodeStateVector(b));
    expect(canonicalState(a)).not.toBe(canonicalState(b));

    exchange(a, b);
    expect(textOf(a).toString()).toBe('');
    expect(canonicalState(a)).toBe(canonicalState(b));
  });
});

describe('verdict', () => {
  const state = (overrides: Partial<ReplicaState> & Pick<ReplicaState, 'letter'>) => ({
    state: 'same',
    hash: 'aaaa',
    connected: true,
    synced: true,
    pending: 0,
    ...overrides,
  });

  it('is converged when every replica is synced, nothing is on its way and states match', () => {
    expect(verdict([state({ letter: 'A' }), state({ letter: 'B' })], 0)).toEqual({
      state: 'converged',
      hash: 'aaaa',
    });
  });

  it('compares the full state, not the displayed hash', () => {
    const result = verdict(
      [state({ letter: 'A', state: 'one' }), state({ letter: 'B', state: 'two' })],
      0,
    );
    expect(result.state).toBe('diverged');
  });

  it('is never converged while a replica is cut off, reconnecting or unacknowledged', () => {
    const cut = verdict(
      [state({ letter: 'A', connected: false, synced: false }), state({ letter: 'B' })],
      0,
    );
    expect(cut).toEqual({
      state: 'diverged',
      hashes: [
        { client: 'A offline', hash: 'aaaa' },
        { client: 'B', hash: 'aaaa' },
      ],
    });
    const reconnecting = verdict(
      [state({ letter: 'A', synced: false }), state({ letter: 'B' })],
      0,
    );
    expect(reconnecting).toEqual({ state: 'syncing', inFlight: 1 });
    const queuedOffline = verdict(
      [state({ letter: 'A', connected: false, synced: false, pending: 2 }), state({ letter: 'B' })],
      0,
    );
    expect(queuedOffline.state).toBe('diverged');
  });

  it('is diverged while a cut-off client holds its own edits', () => {
    const result = verdict(
      [
        state({
          letter: 'A',
          state: 'x',
          hash: '3b10c4e2',
          connected: false,
          synced: false,
          pending: 1,
        }),
        state({ letter: 'B', state: 'y', hash: '7c2e91af' }),
      ],
      0,
    );
    expect(result).toEqual({
      state: 'diverged',
      hashes: [
        { client: 'A offline', hash: '3b10c4e2' },
        { client: 'B', hash: '7c2e91af' },
      ],
    });
  });

  it('groups connected replicas with the same state', () => {
    const result = verdict(
      [
        state({ letter: 'A', state: 'one', hash: 'h1' }),
        state({ letter: 'B', state: 'one', hash: 'h1' }),
        state({ letter: 'C', state: 'two', hash: 'h2' }),
      ],
      0,
    );
    expect(result).toEqual({
      state: 'diverged',
      hashes: [
        { client: 'A B', hash: 'h1' },
        { client: 'C', hash: 'h2' },
      ],
    });
  });

  it('is syncing while updates travel or connected clients wait for acknowledgements', () => {
    expect(verdict([state({ letter: 'A' }), state({ letter: 'B', state: 'b' })], 2)).toEqual({
      state: 'syncing',
      inFlight: 2,
    });
    expect(
      verdict([state({ letter: 'A', synced: false, pending: 3 }), state({ letter: 'B' })], 0),
    ).toEqual({ state: 'syncing', inFlight: 3 });
    expect(verdict([state({ letter: 'A' }), state({ letter: 'B' })], 1)).toEqual({
      state: 'syncing',
      inFlight: 1,
    });
  });

  it('does not count queued edits of a cut-off client as in flight', () => {
    const result = verdict(
      [
        state({ letter: 'A', state: 'one', connected: false, synced: false, pending: 2 }),
        state({ letter: 'B', state: 'two' }),
      ],
      1,
    );
    expect(result).toEqual({ state: 'syncing', inFlight: 1 });
  });
});
