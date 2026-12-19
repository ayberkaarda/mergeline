import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { divergence, docState } from './test-utils.js';

/** The convergence oracle of the fuzz test must reject every kind of divergence it claims to. */

const content = (doc: Y.Doc) => doc.getText('t').toString();

function replica(clientID: number): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  return doc;
}

/** Records every update `doc` produces from now on. */
function recorder(doc: Y.Doc): Uint8Array[] {
  const updates: Uint8Array[] = [];
  doc.on('update', (update: Uint8Array) => updates.push(update));
  return updates;
}

describe('convergence oracle', () => {
  it('accepts replicas that hold the same state', () => {
    const a = replica(1);
    a.getText('t').insert(0, 'hello');
    a.getText('t').delete(1, 2);
    const b = replica(2);
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(divergence([a, b], content)).toBeUndefined();
  });

  it('rejects equal content and state vectors with different deletions', () => {
    const a = replica(1);
    a.getText('t').insert(0, 'aa');
    const b = replica(2);
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    // Each deletes a different copy of the same character; deletions do not advance the clock.
    a.getText('t').delete(0, 1);
    b.getText('t').delete(1, 1);
    expect(content(a)).toBe(content(b));
    expect(Y.encodeStateVector(a)).toEqual(Y.encodeStateVector(b));
    expect(divergence([a, b], content)).toMatch(/deleteSet/);
  });

  it('rejects a replay that misses the last update', () => {
    const a = replica(1);
    const updates = recorder(a);
    a.getText('t').insert(0, 'abc');
    a.getText('t').insert(3, 'def');
    const expected = docState(a, content);
    const truncated = replica(2);
    for (const update of updates.slice(0, -1)) Y.applyUpdate(truncated, update);
    expect(divergence([truncated], content, expected)).toMatch(/stateVector/);
    expect(divergence([replica(3)], content, expected)).toMatch(/stateVector/);
  });

  it('rejects a replay that misses a deletion', () => {
    const a = replica(1);
    const updates = recorder(a);
    a.getText('t').insert(0, 'abc');
    a.getText('t').delete(0, 1);
    const expected = docState(a, content);
    const truncated = replica(2);
    Y.applyUpdate(truncated, updates[0]!);
    expect(divergence([truncated], content, expected)).toMatch(/deleteSet/);
  });

  it('rejects documents with pending structs or a pending delete set', () => {
    const a = replica(1);
    const updates = recorder(a);
    a.getText('t').insert(0, 'abc');
    a.getText('t').insert(3, 'def');
    a.getText('t').delete(0, 2);
    const [, second, deletion] = updates;

    const missingParent = replica(2);
    Y.applyUpdate(missingParent, second!);
    expect(missingParent.store.pendingStructs).not.toBeNull();
    expect(divergence([missingParent], content)).toMatch(/pending structs/);

    const missingTarget = replica(3);
    Y.applyUpdate(missingTarget, deletion!);
    expect(missingTarget.store.pendingDs).not.toBeNull();
    expect(divergence([missingTarget], content)).toMatch(/pending delete set/);
  });
});
