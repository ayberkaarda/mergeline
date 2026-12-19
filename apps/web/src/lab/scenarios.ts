import type { Block } from './content';

export type Slot = 'a' | 'b' | 'c' | 'd';

export interface NetworkSettings {
  /** One-way delay, 0–2000 ms. */
  readonly latencyMs: number;
  /** Extra random delay, 0–500 ms; frames still arrive in order. */
  readonly jitterMs: number;
  /** Share of frames lost, 0–50 %. */
  readonly dropPercent: number;
}

export const DEFAULT_NETWORK: NetworkSettings = { latencyMs: 40, jitterMs: 0, dropPercent: 0 };

/** What a scenario script can do; every step waits for the previous one. */
export interface ScriptApi {
  wait(ms: number): Promise<void>;
  cut(slot: Slot): void;
  plug(slot: Slot): void;
  /** Types `text` one character at a time at the start or end of `needle`. */
  type(slot: Slot, needle: string, edge: 'start' | 'end', text: string): Promise<void>;
  /** Deletes `needle` (its first occurrence) one character at a time, from the end. */
  erase(slot: Slot, needle: string): Promise<void>;
  /** Removes the list item or block that contains `needle`. */
  deleteBlock(slot: Slot, needle: string): void;
  /** Adds a list item after the one containing `needle` and types `text` into it. */
  addListItem(slot: Slot, needle: string, text: string): Promise<void>;
  /** Runs steps at the same time. */
  together(...steps: Promise<void>[]): Promise<void>;
}

export interface Scenario {
  readonly id: string;
  readonly label: string;
  /** Room name shown in the relay lane. */
  readonly room: string;
  readonly clients: 2 | 3 | 4;
  readonly content: readonly Block[];
  readonly network: Partial<Record<Slot, Partial<NetworkSettings>>>;
  readonly script: (lab: ScriptApi) => Promise<void>;
}

const RELEASE: readonly Block[] = [
  { kind: 'heading', text: 'Release checklist' },
  { kind: 'paragraph', text: 'Ship the release on Friday.' },
  { kind: 'bullets', items: ['Changelog drafted', 'Migration run on a copy of production'] },
];

export const SCENARIOS: readonly Scenario[] = [
  {
    id: 'same-sentence',
    label: 'Same sentence, one client offline',
    room: 'release-checklist',
    clients: 2,
    content: RELEASE,
    network: { a: { latencyMs: 120 }, b: { latencyMs: 40, dropPercent: 5 } },
    script: async (lab) => {
      await lab.wait(400);
      lab.cut('a');
      await lab.wait(500);
      await lab.together(
        lab.type('a', 'release', 'start', 'signed '),
        (async () => {
          await lab.wait(150);
          await lab.type('b', 'release', 'start', 'tested ');
          await lab.erase('b', 'on ');
          await lab.type('b', 'Friday', 'start', 'by ');
        })(),
      );
      await lab.wait(3000);
      lab.plug('a');
    },
  },
  {
    id: 'standup',
    label: 'Standup notes, flaky network',
    room: 'standup',
    clients: 4,
    content: [
      { kind: 'heading', text: 'Standup notes' },
      {
        kind: 'bullets',
        items: [
          'Relay: compaction job merged',
          'Lab: packet drop slider done',
          'Inspector: tombstone view',
        ],
      },
    ],
    network: {
      a: { latencyMs: 40 },
      b: { latencyMs: 60, dropPercent: 5 },
      c: { latencyMs: 300, jitterMs: 120, dropPercent: 30 },
      d: { latencyMs: 40 },
    },
    script: async (lab) => {
      await lab.wait(300);
      lab.cut('d');
      await lab.together(
        lab.type('a', 'compaction job merged', 'end', ', snapshot every 200 updates'),
        lab.type('b', 'tombstone view', 'end', ' needs review'),
        lab.type('c', 'slider done', 'end', ', tested at 30 %'),
        lab.addListItem('d', 'tombstone view', 'Fuzz: 10 000 seeds, all converged'),
      );
      await lab.wait(3000);
      lab.plug('d');
    },
  },
  {
    id: 'delete-edit',
    label: 'Line deleted while edited offline',
    room: 'kitchen-plan',
    clients: 2,
    content: [
      { kind: 'heading', text: 'Kitchen renovation' },
      { kind: 'paragraph', text: 'Fitters arrive on Monday the 14th.' },
      {
        kind: 'bullets',
        items: ['Worktop: oak, oiled', 'Tiles: matte, large format', 'Sink: single bowl'],
      },
    ],
    network: { a: { latencyMs: 60 }, b: { latencyMs: 60 } },
    script: async (lab) => {
      await lab.wait(400);
      lab.cut('b');
      await lab.wait(300);
      await lab.together(
        lab.type('b', 'large format', 'end', ', grout in warm grey'),
        (async () => {
          await lab.wait(600);
          lab.deleteBlock('a', 'Tiles: matte');
        })(),
      );
      await lab.wait(3000);
      lab.plug('b');
    },
  },
  {
    id: 'slow-link',
    label: 'Both typing over a slow link',
    room: 'release-checklist',
    clients: 2,
    content: RELEASE,
    network: {
      a: { latencyMs: 900, jitterMs: 200 },
      b: { latencyMs: 700, jitterMs: 200 },
    },
    script: async (lab) => {
      await lab.wait(300);
      await lab.together(
        lab.type('a', 'on Friday.', 'end', ' Tag it first.'),
        lab.type('b', 'Ship the', 'start', 'Please '),
      );
    },
  },
];

export const DEFAULT_SCENARIO: Scenario = SCENARIOS[0] as Scenario;

export function scenarioById(id: string): Scenario {
  return SCENARIOS.find((scenario) => scenario.id === id) ?? DEFAULT_SCENARIO;
}
