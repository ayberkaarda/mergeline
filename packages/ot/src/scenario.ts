import type { LinkConditions } from './network.js';

/** Where an edit happens: a character offset (clamped to the text) or the end of the text. */
export type Position = number | 'end';

export type ScenarioStep =
  | { at: number; kind: 'insert'; client: string; index: Position; text: string }
  | { at: number; kind: 'delete'; client: string; index: Position; length: number }
  /** Types `text` one character every `intervalMs` (default 50), starting at `index`. */
  | { at: number; kind: 'type'; client: string; index: Position; text: string; intervalMs?: number }
  /** Cuts every link of the client (to the server and to peers). */
  | { at: number; kind: 'offline'; client: string }
  | { at: number; kind: 'online'; client: string }
  /** Changes the latency, jitter or loss of the client's link to the server. */
  | {
      at: number;
      kind: 'conditions';
      client: string;
      conditions: Partial<Omit<LinkConditions, 'online'>>;
    }
  /** The server (OT) or relay (CRDT) goes down; its stored state survives. */
  | { at: number; kind: 'server-down' }
  | { at: number; kind: 'server-up' }
  /** Records every replica's text at this moment. */
  | { at: number; kind: 'checkpoint'; label: string };

export interface ScenarioClient {
  id: string;
  /** Conditions of the link to the server; defaults to online with no delay. */
  link?: Partial<LinkConditions>;
}

export interface PeerLink {
  a: string;
  b: string;
  link?: Partial<LinkConditions>;
}

export interface Scenario {
  id: string;
  title: string;
  summary: string;
  initialText: string;
  clients: ScenarioClient[];
  /**
   * Direct client-to-client links. Only the CRDT engine uses them: the CRDT can merge updates from
   * any replica, while OT with a central server has no peer path.
   */
  peerLinks?: PeerLink[];
  steps: ScenarioStep[];
  /** Seed for jitter and packet loss. */
  seed?: number;
}

const slow = { latencyMs: 120, jitterMs: 0 };

/** Two people type into the same spot of the same sentence at the same time. */
export const concurrentInsert: Scenario = {
  id: 'concurrent-insert',
  title: 'Concurrent insert at the same position',
  summary:
    'A and B both type a word at the same offset while their edits are still in flight. Both engines must order the two words the same way everywhere.',
  initialText: 'Meet at the cafe.',
  clients: [
    { id: 'A', link: slow },
    { id: 'B', link: slow },
  ],
  steps: [
    { at: 0, kind: 'type', client: 'A', index: 12, text: 'old ', intervalMs: 40 },
    { at: 0, kind: 'type', client: 'B', index: 12, text: 'new ', intervalMs: 40 },
  ],
};

/** One person deletes a range while another inserts inside it. */
export const insertDeleteOverlap: Scenario = {
  id: 'insert-delete-overlap',
  title: 'Insert inside a concurrently deleted range',
  summary:
    'A deletes "quick brown " while B inserts "very " in the middle of it. The insert survives and the deleted text stays deleted.',
  initialText: 'The quick brown fox jumps.',
  clients: [
    { id: 'A', link: slow },
    { id: 'B', link: slow },
  ],
  steps: [
    { at: 0, kind: 'delete', client: 'A', index: 4, length: 12 },
    { at: 10, kind: 'insert', client: 'B', index: 10, text: 'very ' },
  ],
};

/** A client edits offline for a while and then reconnects. */
export const offlineBurst: Scenario = {
  id: 'offline-burst',
  title: 'Offline client with many edits reconnecting',
  summary:
    'C goes offline and writes a paragraph while A and B keep editing online. When C comes back, OT transforms its pending work against everything it missed; the CRDT exchanges state vectors and one diff.',
  initialText: 'Notes:\n',
  clients: [
    { id: 'A', link: { latencyMs: 40 } },
    { id: 'B', link: { latencyMs: 60 } },
    { id: 'C', link: { latencyMs: 80 } },
  ],
  steps: [
    { at: 100, kind: 'offline', client: 'C' },
    {
      at: 200,
      kind: 'type',
      client: 'C',
      index: 'end',
      text: 'C wrote this offline. ',
      intervalMs: 30,
    },
    { at: 900, kind: 'delete', client: 'C', index: 0, length: 6 },
    { at: 1000, kind: 'type', client: 'C', index: 0, text: 'Draft', intervalMs: 30 },
    { at: 300, kind: 'type', client: 'A', index: 'end', text: 'A online. ', intervalMs: 50 },
    { at: 1100, kind: 'type', client: 'B', index: 7, text: 'B here. ', intervalMs: 50 },
    { at: 1800, kind: 'delete', client: 'A', index: 0, length: 3 },
    { at: 2000, kind: 'checkpoint', label: 'C still offline' },
    { at: 2500, kind: 'online', client: 'C' },
  ],
};

/** The server goes away for a while; A and B can still reach each other directly. */
export const serverOutage: Scenario = {
  id: 'server-outage',
  title: 'Server unavailable',
  summary:
    'The server is down for three seconds while everyone keeps typing. OT clients keep their edits pending and see nothing from each other; CRDT peers that share a direct link (A and B) still merge pairwise. Everything converges once the server returns.',
  initialText: 'Agenda: ',
  clients: [
    { id: 'A', link: { latencyMs: 50 } },
    { id: 'B', link: { latencyMs: 50 } },
    { id: 'C', link: { latencyMs: 50 } },
  ],
  peerLinks: [{ a: 'A', b: 'B', link: { latencyMs: 20 } }],
  steps: [
    { at: 200, kind: 'server-down' },
    { at: 300, kind: 'type', client: 'A', index: 'end', text: 'budget, ', intervalMs: 40 },
    { at: 800, kind: 'type', client: 'B', index: 'end', text: 'hiring, ', intervalMs: 40 },
    { at: 1300, kind: 'type', client: 'C', index: 8, text: 'roadmap, ', intervalMs: 40 },
    { at: 2500, kind: 'checkpoint', label: 'server still down' },
    { at: 3200, kind: 'server-up' },
  ],
};

/** Jitter and packet loss on both links while two people type. */
export const flakyNetwork: Scenario = {
  id: 'flaky-network',
  title: 'Jitter and packet loss',
  summary:
    'Both links add up to 150 ms of jitter and lose 5% of frames. A lost frame breaks the connection; each protocol recovers through its reconnect handshake.',
  initialText: '',
  clients: [
    { id: 'A', link: { latencyMs: 30, jitterMs: 150, dropRate: 0.05 } },
    { id: 'B', link: { latencyMs: 30, jitterMs: 150, dropRate: 0.05 } },
  ],
  steps: [
    { at: 0, kind: 'type', client: 'A', index: 'end', text: 'Hello from A. ', intervalMs: 35 },
    { at: 0, kind: 'type', client: 'B', index: 0, text: 'B says hi. ', intervalMs: 45 },
    { at: 300, kind: 'delete', client: 'A', index: 0, length: 2 },
  ],
  seed: 7,
};

export const scenarios: readonly Scenario[] = [
  concurrentInsert,
  insertDeleteOverlap,
  offlineBurst,
  serverOutage,
  flakyNetwork,
];

export interface RandomScenarioOptions {
  clients?: number;
  /**
   * Scripted edit actions: an insert, a delete or a typed run. The edits a run applies differ:
   * a typed run is one edit per character, and a delete with nothing left to remove is skipped.
   */
  edits?: number;
  /** Include offline periods, server outages and changing link conditions. */
  partitions?: boolean;
  /** Probability that a frame is lost on each link. */
  dropRate?: number;
  /**
   * Make every character unique (CJK and, for every other one, astral-plane characters that
   * take two UTF-16 code units), so a test can check that no insert is lost or duplicated.
   */
  uniqueText?: boolean;
}

/**
 * A random scenario for fuzzing: random edits at random times over links with random latency,
 * jitter and outages. Everything is back online at the end, so both engines must converge.
 */
export function randomScenario(seed: number, options: RandomScenarioOptions = {}): Scenario {
  const {
    clients: count = 3,
    edits = 40,
    partitions = true,
    dropRate = 0,
    uniqueText = false,
  } = options;
  let nextChar = 0;
  const fresh = (length: number, fallback: string) => {
    if (!uniqueText) return fallback.slice(0, length);
    let out = '';
    for (let i = 0; i < length; i++, nextChar++) {
      out += String.fromCodePoint(nextChar % 2 ? 0x1f300 + nextChar : 0x4e00 + nextChar);
    }
    return out;
  };
  let state = seed >>> 0 || 1;
  const random = () => {
    // xorshift32
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
  const int = (max: number) => Math.floor(random() * max);
  const ids = Array.from({ length: count }, (_, i) => String.fromCharCode(65 + i));
  const clients = ids.map((id) => ({
    id,
    link: { latencyMs: int(120), jitterMs: int(80), dropRate },
  }));
  const steps: ScenarioStep[] = [];
  const horizon = edits * 25;
  for (let i = 0; i < edits; i++) {
    const client = ids[int(count)]!;
    const at = int(horizon);
    const index: Position = random() < 0.2 ? 'end' : int(30);
    const r = random();
    if (r < 0.55) steps.push({ at, kind: 'insert', client, index, text: fresh(1 + int(3), 'xyz') });
    else if (r < 0.85) steps.push({ at, kind: 'delete', client, index, length: 1 + int(4) });
    else
      steps.push({
        at,
        kind: 'type',
        client,
        index,
        text: fresh(3, 'abc'),
        intervalMs: 10 + int(40),
      });
  }
  if (partitions) {
    for (let i = 0; i < Math.max(1, edits / 10); i++) {
      const client = ids[int(count)]!;
      const at = int(horizon);
      steps.push({ at, kind: 'offline', client });
      steps.push({ at: at + int(horizon / 3), kind: 'online', client });
    }
    const down = int(horizon);
    steps.push({ at: down, kind: 'server-down' });
    steps.push({ at: down + int(horizon / 4), kind: 'server-up' });
    const client = ids[int(count)]!;
    steps.push({
      at: int(horizon),
      kind: 'conditions',
      client,
      conditions: { latencyMs: int(300), jitterMs: int(200) },
    });
  }
  const end = horizon * 2;
  steps.push({ at: end, kind: 'server-up' });
  for (const id of ids) steps.push({ at: end, kind: 'online', client: id });
  const peerLinks: PeerLink[] =
    partitions && count > 1 ? [{ a: ids[0]!, b: ids[1]!, link: { latencyMs: int(60) } }] : [];
  return {
    id: `random-${seed}`,
    title: `Random scenario ${seed}`,
    summary: `${count} clients, ${edits} scripted edit actions${partitions ? ' and outages' : ''}.`,
    initialText: uniqueText ? fresh(20, '') : 'The quick brown fox jumps over the lazy dog.',
    clients,
    peerLinks,
    steps,
    seed,
  };
}
