import { describe, expect, it } from 'vitest';
import published from '@mergeline/crdt-wasm/results.json';
import { compact, comparison, median, opsPerSecond, parseResults } from './results';

const engine = {
  localMs: [3, 1, 2],
  remoteMs: [1, 1, 1],
  loadMs: [1, 1, 1],
  stateBytes: 10,
  updateBytes: 20,
  memory: { wasmBytes: 1, heapBytes: 2 },
  curve: [
    [1, 0.5],
    [2, 1],
  ],
};
const sample = {
  schema: 1,
  date: '2026-12-19',
  machine: {
    cpu: 'CPU',
    threads: 4,
    memoryGiB: 8,
    os: 'OS',
    node: 'v22',
    rustc: 'rustc',
    wasmBindgen: 'wb',
    yjs: '13',
  },
  traces: [{ name: 'synthetic', ops: 2, mergeline: engine, yjs: engine }],
};

describe('parseResults', () => {
  it('reads the published results the page ships with', () => {
    const results = parseResults(published);
    expect(results.traces.map((trace) => trace.name)).toEqual(['synthetic', 'automerge-paper']);
    for (const trace of results.traces) {
      expect(trace.mergeline.curve.at(-1)?.[0]).toBe(trace.ops);
      expect(trace.yjs.localMs.length).toBe(trace.mergeline.localMs.length);
      expect(trace.mergeline.memory?.wasmBytes).toBeGreaterThan(0);
    }
  });

  it('accepts a well-formed result and keeps its values', () => {
    const results = parseResults(sample);
    expect(results.machine.threads).toBe(4);
    expect(results.traces[0]?.mergeline.curve).toEqual(engine.curve);
  });

  it.each([
    ['a wrong schema', { ...sample, schema: 2 }, 'schema'],
    ['a bad date', { ...sample, date: '19.12.2026' }, 'date'],
    ['no traces', { ...sample, traces: [] }, 'traces'],
    [
      'a negative time',
      { ...sample, traces: [{ ...sample.traces[0], yjs: { ...engine, localMs: [-1] } }] },
      'traces[0].yjs.localMs[0]',
    ],
    [
      'a curve that goes back',
      {
        ...sample,
        traces: [
          {
            ...sample.traces[0],
            mergeline: {
              ...engine,
              curve: [
                [2, 1],
                [1, 2],
              ],
            },
          },
        ],
      },
      'traces[0].mergeline.curve[1]',
    ],
    ['a missing machine', { ...sample, machine: null }, 'machine'],
  ])('rejects %s', (_, value, path) => {
    expect(() => parseResults(value)).toThrow(path);
  });
});

describe('derived numbers', () => {
  it('takes the median run', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(3);
    expect(opsPerSecond(1000, [500, 250, 1000])).toBe(2000);
  });

  it('gives no rate for a run too short for the clock that timed it', () => {
    expect(opsPerSecond(1000, [0, 0, 0])).toBeUndefined();
    // 1 ms runs on a clock with 0.1 ms steps: ten steps, too few.
    expect(opsPerSecond(1000, [1, 1, 1], 0.1)).toBeUndefined();
    expect(opsPerSecond(1000, [2, 2, 2], 0.1)).toBe(500_000);
  });

  it('says how Mergeline compares in words', () => {
    const speed = { more: 'faster', less: 'slower' };
    const memory = { more: 'more memory', less: 'less memory' };
    expect(comparison(9, 1, 'higher', speed)).toBe('9.0× faster');
    expect(comparison(1.2, 1, 'higher', speed)).toBe('20 % faster');
    expect(comparison(1, 3, 'higher', speed)).toBe('3.0× slower');
    expect(comparison(1, 3, 'lower', memory)).toBe('67 % less memory');
    expect(comparison(3.4, 1, 'lower', memory)).toBe('3.4× more memory');
    expect(comparison(1, 1, 'lower', memory)).toBe('same as Yjs');
    expect(comparison(0, 1, 'lower', memory)).toBe('not comparable');
  });

  it('writes large counts compactly', () => {
    expect(compact(1_532_041)).toBe('1.53 M');
    expect(compact(153_439)).toBe('153 k');
    expect(compact(1_500)).toBe('1.5 k');
    expect(compact(912.4)).toBe('912');
  });
});
