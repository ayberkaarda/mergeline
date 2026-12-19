import { describe, expect, it } from 'vitest';
import { compareScenario, runScenario } from './compare.js';
import {
  concurrentInsert,
  flakyNetwork,
  insertDeleteOverlap,
  offlineBurst,
  randomScenario,
  scenarios,
  serverOutage,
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

describe('randomised convergence', () => {
  it('OT converges over random latencies, outages and partitions', () => {
    let serverTransforms = 0;
    let clientTransforms = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const scenario = randomScenario(seed, { clients: 2 + (seed % 3), edits: 30 });
      const result = runScenario(scenario, 'ot');
      expect(result.converged, `seed ${seed}: ${JSON.stringify(result.finalTexts)}`).toBe(true);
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
      const scenario = randomScenario(seed, { clients: 3, edits: 25, dropRate: 0.03 });
      const result = runScenario(scenario, 'ot');
      expect(result.converged, `seed ${seed}`).toBe(true);
      dropped += result.dropped;
    }
    expect(dropped).toBeGreaterThan(100);
  });

  it('the CRDT converges on the same scenarios', () => {
    for (let seed = 1; seed <= 100; seed++) {
      const scenario = randomScenario(seed, {
        clients: 3,
        edits: 25,
        dropRate: seed % 2 ? 0.03 : 0,
      });
      const result = runScenario(scenario, 'crdt');
      expect(result.converged, `seed ${seed}`).toBe(true);
    }
  });
});
