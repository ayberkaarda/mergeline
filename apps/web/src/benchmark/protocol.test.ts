import { existsSync } from 'node:fs';
import { initCrdt } from '@mergeline/crdt-wasm';
import { syntheticTrace } from '@mergeline/crdt-wasm/synthetic';
import { describe, expect, it } from 'vitest';
import {
  type BenchEngine,
  mergelineEngine,
  runEngines,
  runOnce,
  timerResolution,
  yjsEngine,
} from './live';
import { type BenchResponse, handleRequest, parseRequest } from './protocol';
import { parseEngine } from './results';

const built = existsSync(
  new URL('../../../../packages/crdt-wasm/dist/wasm/mergeline_crdt_bg.wasm', import.meta.url),
);
const load = async () => {
  await initCrdt();
  return true;
};

describe('parseRequest', () => {
  it('accepts a run within the limits', () => {
    expect(parseRequest({ type: 'run', ops: 2000, runs: 3 })).toEqual({
      type: 'run',
      ops: 2000,
      runs: 3,
    });
  });

  it.each([
    null,
    'run',
    { type: 'stop', ops: 10, runs: 1 },
    { type: 'run', ops: 0, runs: 1 },
    { type: 'run', ops: 10, runs: 0 },
    { type: 'run', ops: 1.5, runs: 1 },
    { type: 'run', ops: 10_000_000, runs: 1 },
    { type: 'run', ops: 10, runs: 50 },
  ])('rejects %j', (value) => {
    expect(() => parseRequest(value)).toThrow('Not a valid benchmark request');
  });
});

describe('handleRequest', () => {
  it('reports a bad request as an error message', async () => {
    const posted: BenchResponse[] = [];
    await handleRequest({ type: 'run', ops: -1, runs: 1 }, (r) => posted.push(r), load);
    expect(posted).toEqual([{ type: 'error', message: 'Not a valid benchmark request' }]);
  });

  it('reports a build without the CRDT as an error message', async () => {
    const posted: BenchResponse[] = [];
    await handleRequest(
      { type: 'run', ops: 10, runs: 1 },
      (r) => posted.push(r),
      async () => false,
    );
    expect(posted).toEqual([
      { type: 'error', message: 'This build does not include the Mergeline CRDT' },
    ]);
  });

  it.skipIf(!built)(
    'runs both engines in alternating order, reports progress per run, then a readable result',
    async () => {
      const posted: BenchResponse[] = [];
      await handleRequest({ type: 'run', ops: 800, runs: 2 }, (r) => posted.push(r), load);
      expect(posted.slice(0, 4)).toEqual([
        { type: 'progress', engine: 'mergeline', run: 1, runs: 2, done: 1, total: 4 },
        { type: 'progress', engine: 'yjs', run: 1, runs: 2, done: 2, total: 4 },
        { type: 'progress', engine: 'yjs', run: 2, runs: 2, done: 3, total: 4 },
        { type: 'progress', engine: 'mergeline', run: 2, runs: 2, done: 4, total: 4 },
      ]);
      const done = posted[4];
      if (done?.type !== 'done') throw new Error(`expected a result, got ${JSON.stringify(done)}`);
      expect(done.result.runs).toBe(2);
      expect(done.result.timerResolutionMs).toBeGreaterThanOrEqual(0);
      // The page parses results with the same checks as the published ones.
      for (const engine of [done.result.mergeline, done.result.yjs]) {
        const parsed = parseEngine(structuredClone(engine), 'live');
        expect(parsed.localMs).toHaveLength(2);
        expect(parsed.curve.at(-1)?.[0]).toBe(done.result.ops);
        expect(parsed.memory).toBeUndefined();
      }
    },
  );
});

/** An engine whose documents count their frees and can be made to end with the wrong text. */
function countingEngine(wrongText: boolean) {
  const freed: number[] = [];
  const engine: BenchEngine = {
    name: 'yjs',
    create(replica) {
      return {
        insert: () => undefined,
        delete: () => undefined,
        text: () => (wrongText ? 'wrong' : ''),
        encodeState: () => new Uint8Array(),
        apply: () => undefined,
        free: () => freed.push(replica),
      };
    },
  };
  return { engine, freed };
}

describe('runOnce', () => {
  const trace = { name: 'empty', patches: [], endContent: '' };

  it('frees every document it created', () => {
    const { engine, freed } = countingEngine(false);
    runOnce(engine, trace, () => 0);
    expect(freed).toEqual([1, 2, 3]);
  });

  it('frees the document whose check failed', () => {
    const { engine, freed } = countingEngine(true);
    expect(() => runOnce(engine, trace, () => 0)).toThrow('wrong local result');
    expect(freed).toEqual([1]);
  });
});

describe('timerResolution', () => {
  it('finds the smallest step of a coarse clock', () => {
    let value = 0;
    expect(timerResolution(() => (value += 0.25) - (value % 1))).toBe(1);
  });
});

describe.skipIf(!built)('runEngines', () => {
  it('replays a trace to its final text on both engines, with comparable update sizes', async () => {
    await load();
    const trace = syntheticTrace(1500, 7);
    let tick = 0;
    const clock = () => tick++;
    const order: string[] = [];
    const [own, yjs] = runEngines(
      [mergelineEngine, yjsEngine],
      trace,
      3,
      (engine, trial) => order.push(`${trial} ${engine}`),
      clock,
    );
    if (!own || !yjs) throw new Error('no results');
    expect(order).toEqual(['1 mergeline', '1 yjs', '2 yjs', '2 mergeline', '3 mergeline', '3 yjs']);
    expect(own.localMs).toHaveLength(3);
    expect(own.curve).toHaveLength(40);
    // Both send roughly one small update per edit.
    expect(own.updateBytes / yjs.updateBytes).toBeGreaterThan(0.5);
    expect(own.updateBytes / yjs.updateBytes).toBeLessThan(2);
    expect(own.stateBytes).toBeGreaterThan(0);
  });
});
