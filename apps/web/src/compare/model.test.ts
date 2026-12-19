import {
  compareScenario,
  concurrentInsert,
  insertDeleteOverlap,
  offlineBurst,
  operation,
  randomScenario,
  scenarios,
  serverOutage,
  type TimelineEvent,
} from '@mergeline/ot';
import { describe, expect, it } from 'vitest';
import {
  appliedEdits,
  appliedEditsNote,
  buildSteps,
  choiceFromSearch,
  compareRows,
  formatEdit,
  formatOp,
  parseSeed,
  PICKER_OPTIONS,
  RANDOM,
  scenarioOf,
  searchOf,
  snapshotAt,
  stepTimes,
} from './model';

const edit = (fields: Partial<TimelineEvent>): TimelineEvent => ({
  id: 0,
  t: 0,
  engine: 'ot',
  actor: 'A',
  kind: 'edit',
  detail: '',
  ...fields,
});

describe('op notation', () => {
  it('lists inserts and deletes at their positions in the input', () => {
    expect(formatOp(operation([{ retain: 4 }, { insert: 'very ' }, { retain: 10 }]))).toBe(
      'ins(4,"very ")',
    );
    expect(formatOp(operation([{ retain: 4 }, { delete: 12 }, { retain: 10 }]))).toBe('del(4,12)');
    // After an insert the cursor has moved past it; a delete leaves it where it is.
    expect(
      formatOp(
        operation([{ insert: 'ab' }, { retain: 1 }, { delete: 2 }, { insert: 'x' }, { retain: 1 }]),
      ),
    ).toBe('ins(0,"ab"), ins(3,"x"), del(4,2)');
    expect(formatOp(operation([{ retain: 3 }]))).toBe('noop');
  });

  it('quotes text so spaces and line breaks stay visible', () => {
    expect(formatOp(operation([{ insert: 'a\nb' }]))).toBe('ins(0,"a\\nb")');
    expect(formatEdit(edit({ index: 9, inserted: 'signed ' }))).toBe('ins(9,"signed ")');
    expect(formatEdit(edit({ index: 4, removed: 'quick brown ' }))).toBe('del(4,12)');
  });
});

describe('steps', () => {
  it('describe the insert-inside-delete run step by step', () => {
    const { ot, crdt } = compareScenario(insertDeleteOverlap);
    const otSteps = buildSteps(ot);
    expect(otSteps[0]).toMatchObject({
      n: 1,
      t: 0,
      lead: 'A deletes',
      code: 'del(4,12)',
      flag: { tone: 'wait', word: 'queued, 1 pending' },
    });
    const transform = otSteps.find((s) => s.lead === "Server transforms B's op");
    expect(transform).toMatchObject({
      t: 480,
      text: 'against 1 concurrent op and stores it as revision 2.',
      code: 'T(ins(10,"very "), r1) = ins(4,"very ") → r2',
    });
    expect(transform?.messages.map((m) => m.text)).toEqual(['ack → B 4 B', 'broadcast → A 23 B']);
    const received = otSteps.find((s) => s.lead === "B applies A's op");
    expect(received?.code).toBe('T(del(4,12), pending) = del(4,6), del(9,6) · r1');

    const crdtSteps = buildSteps(crdt);
    expect(crdtSteps[1]).toMatchObject({
      lead: 'B inserts',
      code: 'ins(10,"very ")',
      flag: { tone: 'wait', word: 'kept locally' },
    });
    expect(crdtSteps.find((s) => s.lead === "Relay stores B's update")?.code).toBe(
      'store Yjs update, 28 B',
    );
    expect(crdtSteps.some((s) => s.lead === 'A connects' && s.text === 'to the relay.')).toBe(true);
  });

  it('list each frame under the step that sent it', () => {
    const steps = buildSteps(compareScenario(concurrentInsert).ot);
    const at600 = steps.filter((s) => s.t === 600 && s.actor === 'B');
    // B applies A's revision 1, then the ack for its own revision 2 releases its buffer.
    expect(at600.map((s) => [s.lead, s.code, s.messages.map((m) => m.text)])).toEqual([
      ["B applies A's op", 'T(ins(12,"o"), pending) = ins(12,"o") · r1', []],
      ["B's op is confirmed", 'ack r2', ['submit → server 14 B']],
    ]);
    const transform = steps.find((s) => s.code.endsWith('→ r2'));
    expect(transform?.messages.map((m) => m.text)).toEqual(['ack → B 4 B', 'broadcast → A 19 B']);
  });

  it('show frames nothing else explains as steps of their own', () => {
    const steps = buildSteps(compareScenario(offlineBurst).ot);
    const welcome = steps.find((s) => s.code.startsWith('welcome → C') && s.t > 2500);
    expect(welcome).toMatchObject({ lead: 'Server sends', actor: 'server', messages: [] });
  });

  it('account for every event and every frame exactly once', () => {
    for (const scenario of [...scenarios, randomScenario(7)]) {
      const comparison = compareScenario(scenario);
      for (const run of [comparison.ot, comparison.crdt]) {
        const steps = buildSteps(run);
        const sends = run.timeline.filter((e) => e.kind === 'send');
        const others = run.timeline.filter((e) => e.kind !== 'send' && e.kind !== 'queued');
        const standalone = steps.filter((s) => s.lead.endsWith(' sends'));
        const folded = steps.reduce((sum, s) => sum + s.messages.length, 0);
        expect(folded + standalone.length, `${scenario.id} ${run.engine}`).toBe(sends.length);
        expect(sends.length).toBe(run.messages.attempted);
        expect(steps.length - standalone.length).toBe(others.length);
        expect(steps.map((s) => s.n)).toEqual(steps.map((_, i) => i + 1));
        // Steps stay in virtual-time order.
        expect(steps.map((s) => s.t)).toEqual([...steps.map((s) => s.t)].sort((a, b) => a - b));
      }
    }
  });

  it('are the same for the same seed', () => {
    const first = compareScenario(scenarioOf({ id: RANDOM, seed: 1234 }));
    const second = compareScenario(scenarioOf({ id: RANDOM, seed: 1234 }));
    expect(buildSteps(first.ot)).toEqual(buildSteps(second.ot));
    expect(buildSteps(first.crdt)).toEqual(buildSteps(second.crdt));
    expect(compareRows(first)).toEqual(compareRows(second));
    const other = compareScenario(scenarioOf({ id: RANDOM, seed: 1235 }));
    expect(buildSteps(other.ot)).not.toEqual(buildSteps(first.ot));
  });

  it('merge the moments of both columns', () => {
    const { ot, crdt } = compareScenario(concurrentInsert);
    const times = stepTimes(buildSteps(ot), buildSteps(crdt));
    expect(times).toEqual([...new Set(times)].sort((a, b) => a - b));
    expect(times[0]).toBe(0);
    expect(times.at(-1)).toBe(Math.max(ot.endTime, crdt.endTime));
  });
});

describe('applied edits', () => {
  it('count what the runs applied, not what the script listed', () => {
    const seed42 = compareScenario(randomScenario(42));
    expect(randomScenario(42).summary).toBe('3 clients, 40 scripted edit actions and outages.');
    expect(appliedEdits(seed42.ot)).toBe(50);
    expect(appliedEditsNote(seed42)).toBe(
      'They applied 50 edits in both engines: typing is one edit per character, and a delete with nothing left to remove is skipped.',
    );
    // A delete can find nothing left to remove in one engine and not in the other.
    const seed246 = compareScenario(randomScenario(246));
    expect(appliedEditsNote(seed246)).toMatch(/^They applied 49 edits in OT and 50 in the CRDT:/);
  });
});

describe('snapshots', () => {
  it('end with the texts the run reports', () => {
    for (const scenario of [...scenarios, randomScenario(42)]) {
      const comparison = compareScenario(scenario);
      for (const run of [comparison.ot, comparison.crdt]) {
        const snapshot = snapshotAt(scenario, run, Infinity);
        const texts = Object.fromEntries(snapshot.replicas.map((r) => [r.id, r.text]));
        expect(texts).toEqual({ ...run.finalTexts, server: run.serverText });
        expect(snapshot.allAgree).toBe(run.converged);
      }
    }
  });

  it('start from the base text and match the checkpoints', () => {
    const { ot, crdt } = compareScenario(serverOutage);
    const start = snapshotAt(serverOutage, ot, -1);
    expect(start.replicas.map((r) => r.text)).toEqual(Array(4).fill('Agenda: '));
    expect(start.replicas.map((r) => r.name)).toEqual(['A', 'B', 'C', 'Server']);
    for (const run of [ot, crdt]) {
      for (const checkpoint of run.checkpoints) {
        const snapshot = snapshotAt(serverOutage, run, checkpoint.t);
        const clients = snapshot.replicas.filter((r) => r.id !== 'server');
        expect(Object.fromEntries(clients.map((r) => [r.id, r.text]))).toEqual(checkpoint.texts);
        expect(snapshot.clientsAgree).toBe(checkpoint.clientsAgree);
      }
    }
    // During the outage the CRDT peers A and B already agree; OT clients do not.
    const [otCheck] = ot.checkpoints;
    const [crdtCheck] = crdt.checkpoints;
    expect(otCheck?.texts.A).not.toBe(otCheck?.texts.B);
    expect(crdtCheck?.texts.A).toBe(crdtCheck?.texts.B);
  });
});

describe('comparison table', () => {
  it('shows exactly what the runs measured', () => {
    for (const scenario of [...scenarios, randomScenario(3)]) {
      const comparison = compareScenario(scenario);
      const rows = Object.fromEntries(compareRows(comparison).map((r) => [r.key, r]));
      for (const engine of ['ot', 'crdt'] as const) {
        const run = comparison[engine];
        expect(rows.messages?.[engine].value).toBe(run.messages.count);
        expect(rows.bytes?.[engine].value).toBe(run.messages.bytes);
        expect(rows['server-transforms']?.[engine].value).toBe(run.serverWork.transforms);
        expect(rows['server-operations']?.[engine].value).toBe(run.serverWork.operations);
        expect(rows['client-transforms']?.[engine].value).toBe(run.clientTransforms);
        expect(rows.connections?.[engine].value).toBe(run.connections);
        expect(rows.dropped?.[engine].value).toBe(run.dropped);
        expect(rows['converged-at']?.[engine].value).toBe(run.convergedAt);
      }
    }
  });

  it('formats numbers and notes lost frames', () => {
    const flaky = scenarios.find((s) => s.id === 'flaky-network')!;
    const comparison = compareScenario(flaky);
    const rows = compareRows(comparison);
    const messages = rows.find((r) => r.key === 'messages')!;
    expect(messages.ot.note).toBe(`of ${comparison.ot.messages.attempted} tried`);
    const offline = compareScenario(scenarios.find((s) => s.id === 'offline-burst')!);
    const converged = compareRows(offline).find((r) => r.key === 'converged-at')!;
    expect(converged.ot.text).toBe('3,040 ms');
    const final = compareRows(offline).find((r) => r.key === 'final-text')!;
    expect(final.ot.text).toBe(
      offline.ot.serverText === offline.crdt.serverText ? 'Same in both' : 'Differs from the other',
    );
  });
});

describe('scenario choice', () => {
  it('offers the built-in scenarios and a random one', () => {
    expect(PICKER_OPTIONS.map((o) => o.value)).toEqual([...scenarios.map((s) => s.id), RANDOM]);
  });

  it('name each option by its visible label first', () => {
    for (const option of PICKER_OPTIONS) expect(option.name.startsWith(option.label)).toBe(true);
    expect(PICKER_OPTIONS[0]?.name).toBe('Same spot: Concurrent insert at the same position');
    expect(PICKER_OPTIONS.at(-1)?.name).toBe('Random: scenario from a seed');
  });

  it('round-trips through the query string', () => {
    for (const choice of [{ id: 'offline-burst' }, { id: RANDOM, seed: 99 }]) {
      expect(choiceFromSearch(searchOf(choice))).toEqual(choice);
    }
    expect(choiceFromSearch('')).toEqual({ id: scenarios[0]!.id });
    expect(choiceFromSearch('?scenario=nope')).toEqual({ id: scenarios[0]!.id });
    expect(choiceFromSearch('?scenario=random&seed=x')).toEqual({ id: RANDOM, seed: 42 });
  });

  it('accepts whole-number seeds from 1 to 2^32 - 1', () => {
    expect(parseSeed('42')).toBe(42);
    expect(parseSeed(' 7 ')).toBe(7);
    expect(parseSeed('4294967295')).toBe(4294967295);
    for (const bad of ['', '0', '-1', '1.5', '4294967296', 'abc', '1e3']) {
      expect(parseSeed(bad), bad).toBeNull();
    }
  });

  it('builds random scenarios from the seed', () => {
    expect(scenarioOf({ id: RANDOM, seed: 5 })).toEqual(randomScenario(5));
    expect(scenarioOf({ id: 'server-outage' })).toBe(serverOutage);
  });
});
