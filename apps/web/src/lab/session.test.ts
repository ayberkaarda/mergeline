import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { contentToPlainText } from '@mergeline/editor';
import { locate, textNodes } from './content';
import { prng } from './random';
import { scenarioById, SCENARIOS } from './scenarios';
import * as Y from 'yjs';
import { ackTimeoutFor, changesDocument, LabSession, type Replica } from './session';

/*
 * Every test runs on virtual time: links, backoff, acknowledgement timeouts and scripts all use
 * timers, and the clock only moves when a test advances it. A run is the same on a fast laptop
 * and on a loaded CI machine; the budgets below are simulated milliseconds, not wall time.
 */
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Simulated time per step while waiting. */
const TICK_MS = 10;

/** A started session, destroyed when the test finishes. */
function lab(seed = 1) {
  const session = new LabSession({ random: prng(seed), notifyDelayMs: 0 });
  session.start();
  onTestFinished(() => session.destroy());
  return session;
}

/** Lets `ms` of simulated time pass. */
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** Advances simulated time until `condition` holds, failing after `budgetMs` of it. */
async function waitFor(condition: () => boolean, budgetMs = 30_000, what = 'condition') {
  for (let elapsed = 0; !condition(); elapsed += TICK_MS) {
    if (elapsed > budgetMs) throw new Error(`no ${what} within ${budgetMs} ms of simulated time`);
    await advance(TICK_MS);
  }
}

/** Advances simulated time until `promise` settles, and returns its result. */
async function drive<T>(promise: Promise<T>, budgetMs = 60_000): Promise<T> {
  let settled = false;
  const tracked = promise.finally(() => {
    settled = true;
  });
  tracked.catch(() => undefined);
  await waitFor(() => settled, budgetMs, 'end of the run');
  return tracked;
}

const converged = (session: LabSession) => () =>
  session.getSnapshot().verdict.state === 'converged' &&
  session.getSnapshot().replicas.every((replica) => replica.status === 'synced');

const replica = (session: LabSession, letter: string): Replica => {
  const found = session.replicas.find((candidate) => candidate.letter === letter);
  if (!found) throw new Error(`no client ${letter}`);
  return found;
};

function typeAt(target: Replica, needle: string, text: string) {
  const spot = locate(target.doc, needle);
  spot.text.insert(spot.index, text);
}

describe('LabSession', () => {
  it('starts every client with the scenario content and converged', async () => {
    const session = lab();
    expect(session.replicas.map((r) => r.letter)).toEqual(['A', 'B']);
    expect(session.replicas.map((r) => r.clientId)).toEqual([1873, 4120]);
    await waitFor(converged(session), 5_000, 'initial sync');
    const snapshot = session.getSnapshot();
    expect(new Set(snapshot.replicas.map((r) => r.hash)).size).toBe(1);
    expect(contentToPlainText(replica(session, 'B').doc)).toContain('Ship the release on Friday.');
  });

  it('logs the seed once at the relay when it is started again (a StrictMode remount)', async () => {
    const once = lab();
    await advance(0);
    const twice = lab();
    twice.stop();
    twice.start();
    await waitFor(converged(twice), 5_000, 'initial sync');
    await waitFor(converged(once), 5_000, 'initial sync');
    const seedRows = (session: LabSession) =>
      session.inspector.rows('relay').filter((row) => row.from === 'seed').length;
    expect(seedRows(once)).toBeGreaterThan(0);
    expect(seedRows(twice)).toBe(seedRows(once));
  });

  it('does not credit a reconnecting client with deletions the relay already had', async () => {
    const session = lab();
    await waitFor(converged(session), 5_000, 'initial sync');
    const b = replica(session, 'B');
    const spot = locate(b.doc, 'Friday');
    spot.text.delete(spot.index, 3);
    await waitFor(converged(session), 10_000, 'B deletion synced');
    session.setConnected('a', false);
    const a = replica(session, 'A');
    const ship = locate(a.doc, 'Ship');
    ship.text.delete(ship.index, 1);
    session.setConnected('a', true);
    await waitFor(converged(session), 20_000, 'reconnect');
    const deletions = session.inspector.rows('relay').filter((row) => row.kind === 'del');
    expect(deletions.map((row) => [row.from, row.actor, row.content])).toEqual([
      ['B', undefined, 'Fri'],
      ['A', undefined, 'S'],
    ]);
  });

  it('diverges while a client is cut off and converges after it is plugged back in', async () => {
    const session = lab();
    session.setNetwork('a', { latencyMs: 0, dropPercent: 0 });
    session.setNetwork('b', { latencyMs: 0, dropPercent: 0 });
    await waitFor(converged(session));

    session.setConnected('a', false);
    typeAt(replica(session, 'A'), 'release', 'signed ');
    typeAt(replica(session, 'B'), 'release', 'tested ');
    await waitFor(() => session.getSnapshot().verdict.state === 'diverged', 5_000, 'diverged');
    const diverged = session.getSnapshot();
    expect(diverged.replicas[0]?.cable).toBe('offline');
    expect(diverged.replicas[0]?.pending).toBeGreaterThan(0);

    session.setConnected('a', true);
    await waitFor(converged(session), 10_000, 'converged after reconnect');
    for (const letter of ['A', 'B']) {
      // Same origins: the lower client id (A, 1873) goes left of B (4120).
      expect(contentToPlainText(replica(session, letter).doc)).toContain(
        'Ship the signed tested release on Friday.',
      );
    }
  });

  it('converges over latency, jitter and packet loss', async () => {
    const session = lab(7);
    session.setNetwork('a', { latencyMs: 80, jitterMs: 40, dropPercent: 20 });
    session.setNetwork('b', { latencyMs: 30, jitterMs: 20, dropPercent: 20 });
    await waitFor(converged(session), 15_000, 'initial sync');
    for (let i = 0; i < 6; i++) {
      typeAt(replica(session, i % 2 ? 'A' : 'B'), 'Friday', `${i}`);
      await advance(30);
    }
    await waitFor(converged(session), 20_000, 'converged over a lossy link');
    expect(session.getSnapshot().replicas[0]?.stats.dropped).toBeGreaterThan(0);
  }, 30_000);

  it('lets a client join late and catch up from the relay', async () => {
    const session = lab();
    await waitFor(converged(session));
    typeAt(replica(session, 'A'), 'Friday', 'next ');
    await waitFor(converged(session));
    session.setClientCount(4);
    expect(session.replicas.map((r) => r.letter)).toEqual(['A', 'B', 'C', 'D']);
    await waitFor(converged(session), 10_000, 'late joiners synced');
    expect(contentToPlainText(replica(session, 'D').doc)).toContain('on next Friday.');

    session.setClientCount(2);
    session.setClientCount(3);
    // A re-added client never reuses an id that already wrote to the document.
    expect(new Set(session.replicas.map((r) => r.clientId)).size).toBe(3);
    await waitFor(converged(session), 10_000, 'converged after re-adding C');
  }, 30_000);

  it('plays the same-sentence scenario to the documented merge', async () => {
    const session = lab();
    const diverged: boolean[] = [];
    session.subscribe(() => diverged.push(session.getSnapshot().verdict.state === 'diverged'));
    await drive(session.play(scenarioById('same-sentence')));
    await waitFor(converged(session), 15_000, 'scenario converged');
    expect(diverged).toContain(true);
    const text = contentToPlainText(replica(session, 'A').doc);
    expect(text).toContain('Ship the signed tested release by Friday.');
    expect(contentToPlainText(replica(session, 'B').doc)).toBe(text);
  }, 30_000);

  it.each(SCENARIOS.map((scenario) => scenario.id).filter((id) => id !== 'same-sentence'))(
    'plays the %s scenario and ends converged',
    async (id) => {
      const session = lab(3);
      await drive(session.play(scenarioById(id)));
      session.healAll();
      await waitFor(converged(session), 30_000, `${id} converged`);
    },
  );

  it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])(
    'ends converged after random cuts and edits (seed %i)',
    async (seed) => {
      const session = lab(seed);
      session.setClientCount(3);
      const random = prng(seed * 7919);
      for (const r of session.replicas) {
        session.setNetwork(r.slot, {
          latencyMs: Math.floor(random() * 60),
          jitterMs: Math.floor(random() * 30),
          dropPercent: Math.floor(random() * 15),
        });
      }
      await drive(session.fuzz(60, seed));
      await waitFor(converged(session), 30_000, `seed ${seed} converged`);
      const texts = session.replicas.map((r) => textNodes(r.doc).map(String).join('\n'));
      expect(new Set(texts).size).toBe(1);
      // The fuzzer really cut cables: some client had to connect again.
      expect(session.getSnapshot().replicas.some((r) => r.stats.connections > 1)).toBe(true);
    },
  );

  it('stays converged through the periodic handshakes of an idle room with deletions', async () => {
    const session = lab(4);
    session.setClientCount(3);
    for (const r of session.replicas) session.setNetwork(r.slot, { latencyMs: 40, jitterMs: 20 });
    await waitFor(converged(session), 30_000, 'late joiner synced');
    for (const r of session.replicas) {
      const spot = locate(r.doc, 'release');
      spot.text.delete(spot.index, 2 + r.letter.charCodeAt(0) - 65);
    }
    await waitFor(converged(session), 30_000, 'converged after deletions');
    // Every client re-handshakes every 1.5 s and receives the delete set again; that repeat is
    // not a change on its way, so the verdict must not flip to "syncing" while nothing happens.
    const seen = new Set<string>();
    for (let elapsed = 0; elapsed < 6_000; elapsed += TICK_MS) {
      await advance(TICK_MS);
      seen.add(session.getSnapshot().verdict.state);
    }
    expect([...seen]).toEqual(['converged']);
    expect(session.getSnapshot().replicas.every((r) => r.stats.framesDown > 6)).toBe(true);
  });

  it('keeps every client in its own document', async () => {
    const session = lab();
    const [a, b] = session.replicas;
    expect(a?.doc).not.toBe(b?.doc);
    session.setConnected('b', false);
    typeAt(replica(session, 'A'), 'Friday', 'only A ');
    await advance(50);
    expect(contentToPlainText(replica(session, 'B').doc)).not.toContain('only A');
  });

  it('keeps playing safely when the text a script needs is edited away', async () => {
    const session = lab();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const playing = session.play(scenarioById('same-sentence'));
      await waitFor(() => session.getSnapshot().replicas[0]?.cable === 'offline', 5_000, 'cut');
      // Remove the word both clients are about to type in front of.
      for (const target of session.replicas) {
        const spot = locate(target.doc, 'release');
        spot.text.delete(spot.index, 'release'.length);
      }
      session.setClientCount(4);
      expect(session.replicas).toHaveLength(2);
      await drive(playing);
      expect(session.getSnapshot().playing).toBe(false);
      await waitFor(converged(session), 15_000, 'converged after a failed script');
      await advance(50);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 30_000);

  it('gives clients that join later ids that were never used in the room', () => {
    const session = lab();
    const seen = new Set(session.replicas.map((r) => r.clientId));
    for (let round = 0; round < 50; round++) {
      session.setClientCount(4);
      session.setClientCount(2);
    }
    session.setClientCount(4);
    for (const r of session.replicas.slice(2)) {
      expect(seen.has(r.clientId)).toBe(false);
      seen.add(r.clientId);
    }
    expect(session.replicas[3]?.clientId).toBeGreaterThan(session.replicas[2]?.clientId ?? 0);
  });
});

describe('ackTimeoutFor', () => {
  it('stays above the slowest round trip the sliders allow', () => {
    const slowest = { latencyMs: 2000, jitterMs: 500, dropPercent: 50 };
    expect(ackTimeoutFor(slowest)).toBeGreaterThan(2 * (2000 + 500) + 500);
    expect(ackTimeoutFor({ latencyMs: 0, jitterMs: 0, dropPercent: 0 })).toBeGreaterThanOrEqual(
      1000,
    );
  });
});

describe('changesDocument', () => {
  it('tells new insertions and deletions from a repeat of known state', () => {
    const a = new Y.Doc();
    a.clientID = 1;
    const text = a.getText('t');
    text.insert(0, 'abc');
    const b = new Y.Doc();
    b.clientID = 2;
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    expect(changesDocument(b, Y.encodeStateAsUpdate(a))).toBe(false);

    text.delete(1, 1);
    const withDeletion = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
    expect(changesDocument(b, withDeletion)).toBe(true);
    Y.applyUpdate(b, withDeletion);
    // A periodic handshake resends the delete set: nothing new for b.
    expect(changesDocument(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)))).toBe(false);

    text.insert(0, 'x');
    expect(changesDocument(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)))).toBe(true);
  });
});
