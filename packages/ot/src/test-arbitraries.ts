import * as fc from 'fast-check';
import { OperationBuilder, type Operation } from './operation.js';

const alphabet = fc.constantFrom('a', 'b', 'c', 'x', 'y', ' ', '\n');

export const text = (maxLength = 20): fc.Arbitrary<string> =>
  fc.array(alphabet, { maxLength }).map((chars) => chars.join(''));

type Step = { kind: 0 | 1 | 2; n: number; text: string };

const step: fc.Arbitrary<Step> = fc.record({
  kind: fc.constantFrom(0 as const, 1 as const, 2 as const),
  n: fc.integer({ min: 1, max: 5 }),
  text: text(4),
});

/** A random operation over a document of `length`. */
export function operationOn(length: number): fc.Arbitrary<Operation> {
  return fc.array(step, { maxLength: 8 }).map((steps) => {
    const b = new OperationBuilder();
    let left = length;
    for (const s of steps) {
      if (s.kind === 0) {
        const n = Math.min(s.n, left);
        b.retain(n);
        left -= n;
      } else if (s.kind === 1) {
        b.insert(s.text);
      } else {
        const n = Math.min(s.n, left);
        b.delete(n);
        left -= n;
      }
    }
    return b.retain(left).build();
  });
}

/** A document with two concurrent operations on it. */
export const docWithTwoOps = text().chain((doc) =>
  fc.tuple(fc.constant(doc), operationOn(doc.length), operationOn(doc.length)),
);

/** A document with two consecutive operations. */
export const docWithSequence = text().chain((doc) =>
  operationOn(doc.length).chain((a) =>
    fc.tuple(fc.constant(doc), fc.constant(a), operationOn(a.targetLength)),
  ),
);
