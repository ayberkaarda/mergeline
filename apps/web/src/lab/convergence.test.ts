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

describe('verdict', () => {
  const state = (overrides: Partial<ReplicaState> & Pick<ReplicaState, 'letter'>) => ({
    hash: 'aaaa',
    connected: true,
    synced: true,
    pending: 0,
    ...overrides,
  });

  it('is converged when every replica has the same hash and nothing is on its way', () => {
    expect(verdict([state({ letter: 'A' }), state({ letter: 'B' })], 0)).toEqual({
      state: 'converged',
      hash: 'aaaa',
    });
  });

  it('is diverged while a cut-off client holds its own edits', () => {
    const result = verdict(
      [
        state({ letter: 'A', hash: '3b10c4e2', connected: false, synced: false, pending: 1 }),
        state({ letter: 'B', hash: '7c2e91af' }),
      ],
      0,
    );
    expect(result).toEqual({
      state: 'diverged',
      hashes: [
        { client: 'A', hash: '3b10c4e2' },
        { client: 'B', hash: '7c2e91af' },
      ],
    });
  });

  it('groups replicas with the same hash', () => {
    const result = verdict(
      [
        state({ letter: 'A', hash: 'one' }),
        state({ letter: 'B', hash: 'one' }),
        state({ letter: 'C', hash: 'two', connected: false, synced: false }),
      ],
      0,
    );
    expect(result).toEqual({
      state: 'diverged',
      hashes: [
        { client: 'A B', hash: 'one' },
        { client: 'C', hash: 'two' },
      ],
    });
  });

  it('is syncing while updates travel or connected clients wait for acknowledgements', () => {
    expect(verdict([state({ letter: 'A' }), state({ letter: 'B', hash: 'bbbb' })], 2)).toEqual({
      state: 'syncing',
      inFlight: 2,
    });
    expect(
      verdict([state({ letter: 'A', synced: false, pending: 3 }), state({ letter: 'B' })], 0),
    ).toEqual({ state: 'syncing', inFlight: 3 });
    // Equal content but an update still travelling: not converged yet.
    expect(verdict([state({ letter: 'A' }), state({ letter: 'B' })], 1)).toEqual({
      state: 'syncing',
      inFlight: 1,
    });
  });

  it('does not count queued edits of a cut-off client as in flight', () => {
    const result = verdict(
      [
        state({ letter: 'A', hash: 'one', connected: false, synced: false, pending: 2 }),
        state({ letter: 'B', hash: 'two' }),
      ],
      1,
    );
    expect(result).toEqual({ state: 'syncing', inFlight: 1 });
  });
});
