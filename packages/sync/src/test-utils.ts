/** Helpers shared by the tests; excluded from the build. */
import * as Y from 'yjs';

/** Small deterministic PRNG (mulberry32) so failures are reproducible from the seed. */
export function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Polls `condition` until it holds, failing after `timeoutMs`. */
export async function waitFor(
  condition: () => boolean,
  timeoutMs = 5_000,
  message = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Everything two converged replicas must agree on: which operations they have seen (state
 * vector), which of them are deleted (normalized delete set) and what the document renders as.
 * Equal content alone is not enough: two replicas that deleted different copies of the same
 * character look the same until the next edit lands next to the difference.
 */
export interface DocState {
  stateVector: string;
  deleteSet: string;
  content: string;
}

export function docState(doc: Y.Doc, content: (doc: Y.Doc) => string): DocState {
  const stateVector = [...Y.decodeStateVector(Y.encodeStateVector(doc))]
    .sort(([a], [b]) => a - b)
    .map(([client, clock]) => `${client}:${clock}`)
    .join(',');
  const deleteSet = [...Y.createDeleteSetFromStructStore(doc.store).clients]
    .sort(([a], [b]) => a - b)
    .map(([client, items]) => {
      const ranges: Array<[number, number]> = [];
      for (const { clock, len } of [...items].sort((x, y) => x.clock - y.clock)) {
        const last = ranges.at(-1);
        if (last && last[0] + last[1] >= clock) {
          last[1] = Math.max(last[1], clock + len - last[0]);
        } else {
          ranges.push([clock, len]);
        }
      }
      return `${client}:${ranges.map(([clock, len]) => `${clock}+${len}`).join(';')}`;
    })
    .join(',');
  return { stateVector, deleteSet, content: content(doc) };
}

/**
 * Why `docs` have not converged, or `undefined` when they have: every document must have
 * integrated everything it received (no pending structs or deletions waiting for missing
 * dependencies) and hold the same state as `expected` (by default the first document).
 */
export function divergence(
  docs: Y.Doc[],
  content: (doc: Y.Doc) => string,
  expected: DocState = docState(docs[0]!, content),
): string | undefined {
  for (const [i, doc] of docs.entries()) {
    if (doc.store.pendingStructs) return `document ${i} holds pending structs`;
    if (doc.store.pendingDs) return `document ${i} holds a pending delete set`;
    const state = docState(doc, content);
    for (const key of ['stateVector', 'deleteSet', 'content'] as const) {
      if (state[key] !== expected[key]) {
        const show = (value: string) => JSON.stringify(value.slice(0, 120));
        return `document ${i} differs in ${key}: ${show(state[key])} != ${show(expected[key])}`;
      }
    }
  }
  return undefined;
}
