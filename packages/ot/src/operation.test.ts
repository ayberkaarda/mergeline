import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  apply,
  compose,
  deleteAt,
  identity,
  insertAt,
  invert,
  operation,
  OperationError,
  transform,
} from './operation.js';
import { docWithSequence, docWithTwoOps, operationOn, text } from './test-arbitraries.js';

const runs = { numRuns: 2000 };

describe('operation', () => {
  it('normalises components into canonical form', () => {
    const op = operation([
      { retain: 1 },
      { retain: 2 },
      { delete: 1 },
      { insert: 'a' },
      { insert: '' },
      { delete: 1 },
      { retain: 0 },
    ]);
    expect(op.components).toEqual([{ retain: 3 }, { insert: 'a' }, { delete: 2 }]);
    expect(op.baseLength).toBe(5);
    expect(op.targetLength).toBe(4);
  });

  it('applies inserts and deletes', () => {
    expect(apply('hello', insertAt(5, 5, ' world'))).toBe('hello world');
    expect(apply('hello', deleteAt(5, 1, 3))).toBe('ho');
    expect(apply('abc', identity(3))).toBe('abc');
  });

  it('rejects operations of the wrong length', () => {
    expect(() => apply('abc', identity(2))).toThrow(OperationError);
    expect(() => insertAt(2, 3, 'x')).toThrow(OperationError);
    expect(() => compose(identity(2), identity(3))).toThrow(OperationError);
    expect(() => transform(identity(2), identity(3), true)).toThrow(OperationError);
  });

  it('breaks insert ties by the priority flag', () => {
    const a = insertAt(2, 1, 'A');
    const b = insertAt(2, 1, 'B');
    const [a1, b1] = transform(a, b, true);
    expect(apply(apply('xy', a), b1)).toBe('xABy');
    expect(apply(apply('xy', b), a1)).toBe('xABy');
    const [a2, b2] = transform(a, b, false);
    expect(apply(apply('xy', a), b2)).toBe('xBAy');
    expect(apply(apply('xy', b), a2)).toBe('xBAy');
  });

  it('handles an insert inside a concurrently deleted range', () => {
    const del = deleteAt(6, 1, 4); // "abcdef" -> "af"
    const ins = insertAt(6, 3, 'X'); // "abcXdef"
    const [del1, ins1] = transform(del, ins, true);
    expect(apply(apply('abcdef', del), ins1)).toBe('aXf');
    expect(apply(apply('abcdef', ins), del1)).toBe('aXf');
  });

  it('satisfies TP1 for random concurrent operations', () => {
    fc.assert(
      fc.property(docWithTwoOps, fc.boolean(), ([doc, a, b], aFirst) => {
        const [a1, b1] = transform(a, b, aFirst);
        expect(apply(apply(doc, a), b1)).toBe(apply(apply(doc, b), a1));
      }),
      runs,
    );
  });

  it('transforms symmetrically when the priority is swapped', () => {
    fc.assert(
      fc.property(docWithTwoOps, fc.boolean(), ([, a, b], aFirst) => {
        const [a1, b1] = transform(a, b, aFirst);
        const [b2, a2] = transform(b, a, !aFirst);
        expect(a2).toEqual(a1);
        expect(b2).toEqual(b1);
      }),
      runs,
    );
  });

  it('composes consecutive operations', () => {
    fc.assert(
      fc.property(docWithSequence, ([doc, a, b]) => {
        expect(apply(doc, compose(a, b))).toBe(apply(apply(doc, a), b));
      }),
      runs,
    );
  });

  it('can order ties differently for a composed operation than for its parts', () => {
    // "ab": a1 deletes "b", then a2 types "X" where it was; concurrently b appends "B".
    // The composed edit still sits in front of the deleted "b", so it wins the tie against "B";
    // the steps lose it because a2 alone inserts at the end. A client therefore has to send
    // exactly the operation it transformed: ot.js-style clients send the composed buffer.
    const a1 = deleteAt(2, 1, 1);
    const a2 = insertAt(1, 1, 'X');
    const b = insertAt(2, 2, 'B');
    const [aComposed, bAfterComposed] = transform(compose(a1, a2), b, false);
    expect(apply(apply('ab', compose(a1, a2)), bAfterComposed)).toBe('aXB');
    expect(apply(apply('ab', b), aComposed)).toBe('aXB');
    const [, b1] = transform(a1, b, false);
    const [, b2] = transform(a2, b1, false);
    expect(apply(apply(apply('ab', a1), a2), b2)).toBe('aBX');
  });

  it('keeps TP1 when one side is a composition', () => {
    const arb = text().chain((doc) =>
      operationOn(doc.length).chain((a1) =>
        fc.tuple(
          fc.constant(doc),
          fc.constant(a1),
          operationOn(a1.targetLength),
          operationOn(doc.length),
        ),
      ),
    );
    fc.assert(
      fc.property(arb, fc.boolean(), ([doc, a1, a2, b], aFirst) => {
        const a = compose(a1, a2);
        const [a1t, bt] = transform(a, b, aFirst);
        expect(apply(apply(doc, a), bt)).toBe(apply(apply(doc, b), a1t));
      }),
      runs,
    );
  });

  it('inverts operations', () => {
    fc.assert(
      fc.property(
        text().chain((doc) => fc.tuple(fc.constant(doc), operationOn(doc.length))),
        ([doc, op]) => {
          expect(apply(apply(doc, op), invert(doc, op))).toBe(doc);
        },
      ),
      runs,
    );
  });
});
