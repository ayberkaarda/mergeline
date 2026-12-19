import { existsSync } from 'node:fs';
import { initCrdt, WasmTextDoc } from '@mergeline/crdt-wasm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { prng } from '../random';
import { scenarioById, SCENARIOS } from '../scenarios';
import { canonicalCrdtState, CrdtLabSession } from './session';

const built = existsSync(
  new URL('../../../../../packages/crdt-wasm/dist/wasm/mergeline_crdt_bg.wasm', import.meta.url),
);
const required = process.env.MERGELINE_REQUIRE_WASM === '1';

describe('Mergeline CRDT build', () => {
  it.runIf(required)('is present when the job requires it', () => {
    expect(built).toBe(true);
  });
});

/** Simulated time per step while waiting. */
const TICK_MS = 10;

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

async function waitFor(condition: () => boolean, budgetMs = 30_000, what = 'condition') {
  for (let elapsed = 0; !condition(); elapsed += TICK_MS) {
    if (elapsed > budgetMs) throw new Error(`no ${what} within ${budgetMs} ms of simulated time`);
    await advance(TICK_MS);
  }
}

async function drive<T>(promise: Promise<T>, budgetMs = 60_000): Promise<T> {
  let settled = false;
  const tracked = promise.finally(() => {
    settled = true;
  });
  tracked.catch(() => undefined);
  await waitFor(() => settled, budgetMs, 'end of the run');
  return tracked;
}

const converged = (session: CrdtLabSession) => () => {
  const snapshot = session.getSnapshot();
  return (
    snapshot.verdict.state === 'converged' &&
    snapshot.replicas.every((replica) => replica.status === 'synced')
  );
};

const textOf = (session: CrdtLabSession, letter: string): string => {
  const found = session.getSnapshot().replicas.find((r) => r.replica.letter === letter);
  if (!found) throw new Error(`no client ${letter}`);
  return found.text;
};

/**
 * Every client holds exactly the relay's items (ids, content, origins, deletions) and text, and
 * nothing waits in a buffer anywhere. Checked against the relay's copy directly, not through
 * the verdict.
 */
function expectIdentical(session: CrdtLabSession) {
  const { replicas, relay } = session.getSnapshot();
  const relayText = relay.items
    .filter((item) => !item.deleted)
    .map((item) => item.content)
    .join('');
  expect(relay.state).not.toBe('');
  expect(relay.buffered).toBe(0);
  for (const replica of replicas) {
    expect(replica.state).toBe(relay.state);
    expect(replica.text).toBe(relayText);
    expect(replica.buffered).toBe(0);
    expect(replica.pending).toBe(0);
  }
}

describe.skipIf(!built)('CrdtLabSession', () => {
  beforeAll(async () => {
    await initCrdt();
  });
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function lab(seed = 1) {
    const session = new CrdtLabSession({ random: prng(seed), notifyDelayMs: 0 });
    session.start();
    onTestFinished(() => session.destroy());
    return session;
  }

  it('starts every client with the scenario content as plain text, converged', async () => {
    const session = lab();
    await waitFor(converged(session), 5_000, 'converged');
    expect(textOf(session, 'A')).toBe(
      'Release checklist\nShip the release on Friday.\n• Changelog drafted\n' +
        '• Migration run on a copy of production',
    );
    expect(textOf(session, 'B')).toBe(textOf(session, 'A'));
    expect(session.getSnapshot().logSize).toBe(1);
  });

  it('plays the same-sentence scenario: diverged while A is cut, then the documented merge', async () => {
    const session = lab();
    const states: string[] = [];
    session.subscribe(() => states.push(session.getSnapshot().verdict.state));
    await drive(session.play(scenarioById('same-sentence')));
    await waitFor(converged(session), 15_000, 'scenario converged');
    expect(states).toContain('diverged');
    // FugueMax keeps each run whole; the lower replica id (A, 1873) goes left, as with Yjs.
    expect(textOf(session, 'A')).toContain('Ship the signed tested release by Friday.');
    expectIdentical(session);
  }, 30_000);

  it.each(SCENARIOS.map((scenario) => scenario.id).filter((id) => id !== 'same-sentence'))(
    'plays the %s scenario and ends converged',
    async (id) => {
      const session = lab(3);
      await drive(session.play(scenarioById(id)));
      session.healAll();
      await waitFor(converged(session), 30_000, `${id} converged`);
      expectIdentical(session);
    },
    30_000,
  );

  it('keeps the edit made offline to a line that was deleted elsewhere', async () => {
    const session = lab();
    await drive(session.play(scenarioById('delete-edit')));
    await waitFor(converged(session), 30_000, 'converged');
    const text = textOf(session, 'A');
    expect(text).not.toContain('Tiles: matte');
    // The text typed into the deleted line survives on its own: its origins are tombstones.
    expect(text).toContain(', grout in warm grey');
  }, 30_000);

  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])(
    'ends converged after random cuts, edits and packet loss (seed %i)',
    async (seed) => {
      const session = lab(seed);
      session.setClientCount(3);
      const random = prng(seed * 7919);
      for (const replica of session.replicas) {
        session.setNetwork(replica.slot, {
          latencyMs: Math.floor(random() * 60),
          jitterMs: Math.floor(random() * 30),
          dropPercent: Math.floor(random() * 15),
        });
      }
      await drive(session.fuzz(60, seed));
      for (const replica of session.replicas) {
        session.setNetwork(replica.slot, { dropPercent: 0 });
      }
      await waitFor(converged(session), 30_000, `seed ${seed} converged`);
      expectIdentical(session);
    },
    30_000,
  );

  it('catches a late joiner up from the relay', async () => {
    const session = lab();
    session.edit('a', 0, 0, 'Draft: ');
    await waitFor(converged(session), 5_000, 'converged');
    session.setClientCount(4);
    await waitFor(converged(session), 10_000, 'joiners converged');
    expect(textOf(session, 'D').startsWith('Draft: Release checklist')).toBe(true);
    expect(new Set(session.replicas.map((r) => r.clientId)).size).toBe(4);
  }, 30_000);

  it('sends edits made offline as one catch-up update after reconnecting', async () => {
    const session = lab();
    await waitFor(converged(session), 5_000, 'converged');
    session.setConnected('b', false);
    session.edit('b', 0, 0, 'abc');
    session.edit('b', 3, 0, 'def');
    await advance(100);
    const queued = session.getSnapshot().replicas[1];
    expect(queued?.cable).toBe('offline');
    expect(queued?.pending).toBe(2);
    expect(session.getSnapshot().verdict.state).toBe('diverged');
    session.setConnected('b', true);
    await waitFor(converged(session), 10_000, 'converged after reconnect');
    expect(textOf(session, 'A').startsWith('abcdef')).toBe(true);
  }, 30_000);

  it('is not converged while the relay holds a deletion that both broadcasts lost', async () => {
    const session = lab();
    session.setClientCount(3);
    await waitFor(converged(session), 10_000, 'converged');
    session.setNetwork('a', { dropPercent: 100 });
    session.setNetwork('b', { dropPercent: 100 });
    session.edit('c', 0, 1, '');
    const relayHasIt = () => session.getSnapshot().relay.items[0]?.deleted === true;
    await waitFor(
      () => relayHasIt() && session.getSnapshot().replicas[2]?.pending === 0,
      10_000,
      'relay holding the deletion',
    );
    session.setClientCount(2);
    session.setNetwork('a', { dropPercent: 0 });
    session.setNetwork('b', { dropPercent: 0 });
    const snapshot = session.getSnapshot();
    expect(snapshot.replicas.map((replica) => replica.status)).toEqual(['synced', 'synced']);
    expect(snapshot.replicas[0]?.state).toBe(snapshot.replicas[1]?.state);
    expect(snapshot.replicas[0]?.state).not.toBe(snapshot.relay.state);
    expect(snapshot.verdict.state).toBe('diverged');
    // The repair is a Diff that only deletes; the relay lane lists it as a change.
    await waitFor(converged(session), 10_000, 'repaired');
    expectIdentical(session);
    expect(textOf(session, 'A').startsWith('elease checklist')).toBe(true);
    expect(
      session
        .getSnapshot()
        .packets.some((packet) => packet.kind === 'Diff' && packet.carriesUpdate),
    ).toBe(true);
  }, 30_000);

  it('lists a diff in the relay lane only when it brings the client something new', async () => {
    const session = lab();
    await waitFor(converged(session), 5_000, 'converged');
    const seen = new Set<string>();
    session.subscribe(() => seen.add(session.getSnapshot().verdict.state));
    // Several periodic handshakes pass with nothing to sync.
    await advance(6_000);
    expect(seen.has('syncing')).toBe(false);
    expect(session.getSnapshot().replicas.every((r) => r.stats.framesDown > 4)).toBe(true);
  }, 30_000);
});

describe.skipIf(!built)('canonicalCrdtState', () => {
  beforeAll(async () => {
    await initCrdt();
  });

  it('tells apart replicas that show the same text but deleted different items', () => {
    const a = new WasmTextDoc(1);
    a.insert(0, 'aa');
    const b = new WasmTextDoc(2);
    b.applyUpdate(a.encodeUpdateSince());
    a.delete(0, 1);
    b.delete(1, 1);
    expect(a.text()).toBe(b.text());
    expect(canonicalCrdtState(a)).not.toBe(canonicalCrdtState(b));
    a.applyUpdate(b.encodeUpdateSince());
    b.applyUpdate(a.encodeUpdateSince());
    expect(canonicalCrdtState(a)).toBe(canonicalCrdtState(b));
    a.destroy();
    b.destroy();
  });

  it('tells apart replicas whose items share ids but not content', () => {
    // Two documents that (wrongly) share a replica id: same ids and state vector, other text.
    const a = new WasmTextDoc(1);
    const b = new WasmTextDoc(1);
    a.insert(0, 'a');
    b.insert(0, 'b');
    expect(a.encodeStateVector()).toEqual(b.encodeStateVector());
    expect(canonicalCrdtState(a)).not.toBe(canonicalCrdtState(b));
    a.destroy();
    b.destroy();
  });
});
