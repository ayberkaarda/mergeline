import { describe, expect, it } from 'vitest';
import { compareScenario, runScenario } from './compare.js';
import type { RunResult } from './runner.js';
import {
  concurrentInsert,
  flakyNetwork,
  insertDeleteOverlap,
  offlineBurst,
  randomScenario,
  scenarios,
  serverOutage,
  type Scenario,
} from './scenario.js';

describe('classic scenarios', () => {
  it('converge on both engines', () => {
    for (const scenario of scenarios) {
      const { ot, crdt } = compareScenario(scenario);
      expect(ot.converged, `${scenario.id} ot`).toBe(true);
      expect(crdt.converged, `${scenario.id} crdt`).toBe(true);
    }
  });

  it('are deterministic', () => {
    for (const scenario of scenarios) {
      expect(compareScenario(scenario)).toEqual(compareScenario(scenario));
    }
  });

  it('order concurrent inserts at the same position the same way', () => {
    const { ot, crdt } = compareScenario(concurrentInsert);
    expect(ot.serverText).toBe('Meet at the old new cafe.');
    expect(crdt.serverText).toBe('Meet at the old new cafe.');
    expect(ot.serverWork.transforms).toBeGreaterThan(0);
    expect(ot.clientTransforms).toBeGreaterThan(0);
    expect(crdt.serverWork.transforms).toBe(0);
    expect(crdt.clientTransforms).toBe(0);
  });

  it('keep an insert made inside a concurrently deleted range', () => {
    const { ot, crdt } = compareScenario(insertDeleteOverlap);
    expect(ot.serverText).toBe('The very fox jumps.');
    expect(crdt.serverText).toBe('The very fox jumps.');
    const transform = ot.timeline.find((e) => e.kind === 'transform' && e.transforms === 1);
    expect(transform?.actor).toBe('server');
  });

  it('record where edits happen and which operations the OT side applied', () => {
    const { ot, crdt } = compareScenario(insertDeleteOverlap);
    for (const run of [ot, crdt]) {
      const edits = run.timeline.filter((e) => e.kind === 'edit');
      expect(edits.map((e) => [e.actor, e.index, e.inserted ?? e.removed])).toEqual([
        ['A', 4, 'quick brown '],
        ['B', 10, 'very '],
      ]);
    }
    // B's insert at 10 arrives after A's delete of 4..16 and lands at 4 as revision 2.
    const transform = ot.timeline.find((e) => e.kind === 'transform' && e.peer === 'B');
    expect(transform?.revision).toBe(2);
    expect(transform?.original?.components).toEqual([
      { retain: 10 },
      { insert: 'very ' },
      { retain: 16 },
    ]);
    expect(transform?.op?.components).toEqual([{ retain: 4 }, { insert: 'very ' }, { retain: 10 }]);
    // An op that needed no transform carries no original.
    const applied = ot.timeline.find((e) => e.kind === 'transform' && e.peer === 'A');
    expect(applied?.revision).toBe(1);
    expect(applied?.original).toBeUndefined();
    const acks = ot.timeline.filter((e) => e.kind === 'ack');
    expect(acks.map((e) => [e.actor, e.revision])).toEqual([
      ['A', 1],
      ['B', 2],
    ]);
  });

  it('tie every frame to the event that sent it', () => {
    const { ot, crdt } = compareScenario(concurrentInsert);
    for (const run of [ot, crdt]) {
      expect(run.timeline.map((e) => e.id)).toEqual(run.timeline.map((_, i) => i));
      for (const event of run.timeline) {
        if (event.cause === undefined) continue;
        expect(['send', 'queued']).toContain(event.kind);
        const cause = run.timeline[event.cause]!;
        expect(cause.actor).toBe(event.actor);
        expect(cause.t).toBe(event.t);
        expect(['send', 'queued']).not.toContain(cause.kind);
      }
    }
    // At 600 ms B first applies A's revision 1, then gets the ack for its own revision 2 and only
    // then sends its buffered keystrokes: the submit belongs to the ack, although the client
    // sends it before it reports the ack.
    const submit = ot.timeline.find((e) => e.t === 600 && e.actor === 'B' && e.kind === 'send');
    expect(submit?.message).toBe('submit');
    const cause = ot.timeline[submit!.cause!];
    expect([cause?.kind, cause?.revision]).toEqual(['ack', 2]);
    expect(cause!.id).toBeGreaterThan(submit!.id);
    const received = ot.timeline.find(
      (e) => e.t === 600 && e.actor === 'B' && e.kind === 'receive',
    );
    expect(received?.id).toBeLessThan(submit!.id);
    // The server's transform owns its ack and broadcast.
    const transform = ot.timeline.find((e) => e.kind === 'transform' && e.revision === 2)!;
    expect(
      ot.timeline.filter((e) => e.cause === transform.id).map((e) => [e.message, e.peer]),
    ).toEqual([
      ['ack', 'B'],
      ['broadcast', 'A'],
    ]);
    // A local edit owns the note that it has to wait, or the frame it sent.
    const firstEdit = ot.timeline.find((e) => e.kind === 'edit' && e.actor === 'A')!;
    expect(ot.timeline.filter((e) => e.cause === firstEdit.id).map((e) => e.kind)).toEqual([
      'queued',
    ]);
    const burst = compareScenario(offlineBurst);
    for (const run of [burst.ot, burst.crdt]) {
      const online = run.timeline.find((e) => e.kind === 'edit' && e.actor === 'A')!;
      const owned = run.timeline.filter((e) => e.cause === online.id);
      expect(
        owned.map((e) => [e.kind, e.peer]),
        run.engine,
      ).toEqual([['send', 'server']]);
    }
  });

  it('leave frames without a cause when nothing else happened', () => {
    // The server answers Hello with the catch-up and Welcome and records nothing else.
    const { ot } = compareScenario(offlineBurst);
    const welcome = ot.timeline.find(
      (e) => e.message === 'welcome' && e.peer === 'C' && e.t > 2500,
    );
    expect(welcome?.cause).toBeUndefined();
  });

  it('report only real online and outage transitions', () => {
    for (const seed of [1, 42, 1234]) {
      const { ot, crdt } = compareScenario(randomScenario(seed));
      for (const run of [ot, crdt]) {
        const up = new Map<string, boolean>();
        for (const event of run.timeline) {
          if (!['offline', 'online', 'server-down', 'server-up'].includes(event.kind)) continue;
          const goesUp = event.kind === 'online' || event.kind === 'server-up';
          expect(up.get(event.actor) ?? true, `${seed} ${run.engine} ${event.t}`).not.toBe(goesUp);
          up.set(event.actor, goesUp);
        }
      }
    }
    // Seed 42 schedules everyone online at the end although only some clients are offline then.
    const { ot } = compareScenario(randomScenario(42));
    const end = Math.max(...randomScenario(42).steps.map((s) => s.at));
    expect(ot.timeline.filter((e) => e.t === end && e.kind === 'online').length).toBeLessThan(3);
  });

  it('rebase a long offline session on reconnect', () => {
    const { ot, crdt } = compareScenario(offlineBurst);
    const [checkpoint] = ot.checkpoints;
    expect(checkpoint?.clientsAgree).toBe(false);
    expect(ot.finalTexts.C).toContain('C wrote this offline.');
    expect(ot.finalTexts.C).toBe(crdt.finalTexts.C);
    // The offline edits are composed into one buffered op that is rebased on the client.
    const cSubmits = ot.timeline.filter(
      (e) => e.actor === 'C' && e.kind === 'send' && e.message === 'submit',
    );
    expect(cSubmits.length).toBeLessThanOrEqual(2);
    expect(ot.clientTransforms).toBeGreaterThan(10);
    // The CRDT answers C's state vector with one diff, and C sends back its offline work as
    // one update.
    const cDiffs = crdt.timeline.filter((e) => e.peer === 'C' && e.message === 'diff');
    expect(cDiffs).toHaveLength(1);
    const cUpdates = crdt.timeline.filter(
      (e) => e.actor === 'C' && e.message === 'update' && e.t >= 2500,
    );
    expect(cUpdates).toHaveLength(1);
  });

  it('stall OT during a server outage while CRDT peers keep merging', () => {
    const { ot, crdt } = compareScenario(serverOutage);
    const [otDuring] = ot.checkpoints;
    const [crdtDuring] = crdt.checkpoints;
    expect(otDuring?.texts).toEqual({
      A: 'Agenda: budget, ',
      B: 'Agenda: hiring, ',
      C: 'Agenda: roadmap, ',
    });
    expect(crdtDuring?.texts.A).toBe(crdtDuring?.texts.B);
    expect(crdtDuring?.texts.A).toContain('budget');
    expect(crdtDuring?.texts.A).toContain('hiring');
    expect(crdtDuring?.texts.C).toBe('Agenda: roadmap, ');
    expect(ot.timeline.some((e) => e.kind === 'queued' && e.actor === 'A')).toBe(true);
    expect(ot.finalTexts.A).toBe('Agenda: budget, hiring, roadmap, ');
  });

  it('recover from lost frames', () => {
    const { ot, crdt } = compareScenario(flakyNetwork);
    expect(ot.dropped).toBeGreaterThan(0);
    expect(ot.connections).toBe(2 + ot.dropped);
    expect(crdt.dropped).toBeGreaterThan(0);
  });

  it('report message counts that match the timeline', () => {
    const result = runScenario(offlineBurst, 'ot');
    const sends = result.timeline.filter((e) => e.kind === 'send');
    expect(sends).toHaveLength(result.messages.count);
    expect(sends.reduce((sum, e) => sum + (e.bytes ?? 0), 0)).toBe(result.messages.bytes);
    expect(result.serverWork.operations).toBe(result.messages.byType.submit?.count);
  });
});

/**
 * Independent oracle: with every character unique, the converged text must hold exactly the
 * initial characters plus everything inserted minus everything deleted, each once.
 */
function expectCharactersPreserved(scenario: Scenario, result: RunResult): void {
  const inserted = [...scenario.initialText];
  const removed = new Set<string>();
  for (const event of result.timeline) {
    if (event.kind !== 'edit') continue;
    if (event.inserted) inserted.push(...event.inserted);
    // Two clients may delete the same character concurrently; it is gone once either way.
    if (event.removed) for (const ch of event.removed) removed.add(ch);
  }
  expect(new Set(inserted).size, 'scenario characters are unique').toBe(inserted.length);
  const want = inserted.filter((ch) => !removed.has(ch)).sort();
  expect([...result.serverText].sort()).toEqual(want);
}

function expectHealthy(scenario: Scenario, result: RunResult): void {
  const label = `${result.engine} seed ${scenario.seed}`;
  expect(result.converged, `${label}: ${JSON.stringify(result.finalTexts)}`).toBe(true);
  expect(
    Object.values(result.pendingAtEnd).every((n) => n === 0),
    label,
  ).toBe(true);
  expectCharactersPreserved(scenario, result);
}

describe('randomised convergence', () => {
  // Coverage: OT 300 lossless + 100 lossy runs, CRDT 100 lossless + 100 lossy runs. Every run
  // has random latency and jitter, offline periods, a server outage and a peer link; lossy runs
  // lose 3% of frames on every link. Characters are unique, half of them surrogate pairs.
  const options = (seed: number, dropRate: number) =>
    randomScenario(seed, { clients: 2 + (seed % 3), edits: 30, dropRate, uniqueText: true });

  it('OT converges without losing or duplicating characters', () => {
    let serverTransforms = 0;
    let clientTransforms = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const scenario = options(seed, 0);
      const result = runScenario(scenario, 'ot');
      expectHealthy(scenario, result);
      serverTransforms += result.serverWork.transforms;
      clientTransforms += result.clientTransforms;
    }
    // The runs really were concurrent.
    expect(serverTransforms).toBeGreaterThan(300);
    expect(clientTransforms).toBeGreaterThan(300);
  });

  it('OT converges over lossy links', () => {
    let dropped = 0;
    for (let seed = 1; seed <= 100; seed++) {
      const scenario = options(seed, 0.03);
      const result = runScenario(scenario, 'ot');
      expectHealthy(scenario, result);
      dropped += result.dropped;
      expect(result.messages.attempted).toBe(
        result.messages.count + result.messages.dropped + result.messages.discarded,
      );
    }
    expect(dropped).toBeGreaterThan(100);
  });

  it('the CRDT converges on the same scenarios', () => {
    let dropped = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const scenario = options(seed, seed > 100 ? 0.03 : 0);
      const result = runScenario(scenario, 'crdt');
      expectHealthy(scenario, result);
      dropped += result.dropped;
    }
    expect(dropped).toBeGreaterThan(100);
  });
});

describe('runner details', () => {
  it('keeps surrogate pairs together when typing at a fixed offset', () => {
    const scenario: Scenario = {
      id: 'emoji',
      title: 'emoji',
      summary: '',
      initialText: '',
      clients: [{ id: 'A' }, { id: 'B' }],
      steps: [{ at: 0, kind: 'type', client: 'A', index: 0, text: '😀x🎉', intervalMs: 10 }],
    };
    for (const engine of ['ot', 'crdt'] as const) {
      expect(runScenario(scenario, engine).serverText).toBe('😀x🎉');
    }
  });

  it('moves edits off the middle of a surrogate pair', () => {
    const scenario: Scenario = {
      id: 'split',
      title: 'split',
      summary: '',
      initialText: 'a😀b',
      clients: [{ id: 'A' }],
      steps: [
        { at: 0, kind: 'insert', client: 'A', index: 2, text: '|' },
        { at: 10, kind: 'delete', client: 'A', index: 0, length: 3 },
      ],
    };
    for (const engine of ['ot', 'crdt'] as const) {
      const result = runScenario(scenario, engine);
      expect(result.serverText).toBe('b');
      expect(result.timeline.find((e) => e.removed)?.removed).toBe('a|😀');
    }
  });

  it('dates convergence by the last visible change', () => {
    // Both delete the same character: the late duplicate delete changes nothing.
    const scenario: Scenario = {
      id: 'same-delete',
      title: 'same delete',
      summary: '',
      initialText: 'abc',
      clients: [
        { id: 'A', link: { latencyMs: 50 } },
        { id: 'B', link: { latencyMs: 60 } },
      ],
      steps: [
        { at: 100, kind: 'delete', client: 'A', index: 1, length: 1 },
        { at: 100, kind: 'delete', client: 'B', index: 1, length: 1 },
      ],
    };
    const ot = runScenario(scenario, 'ot');
    expect(ot.serverText).toBe('ac');
    const lastIntegration = Math.max(
      ...ot.timeline.filter((e) => e.kind === 'receive' || e.kind === 'transform').map((e) => e.t),
    );
    // Later messages that change nothing visible do not delay convergence.
    expect(ot.convergedAt).toBeLessThan(lastIntegration);
    // OT: A's session is ready at 150, its delete reaches the server at 200; B's arrives at 240
    // and is transformed into a no-op.
    expect(ot.convergedAt).toBe(200);
    expect(runScenario(scenario, 'crdt').serverText).toBe('ac');
  });
});
