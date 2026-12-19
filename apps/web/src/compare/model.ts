/**
 * View model of the OT vs CRDT page: turns the timelines that `@mergeline/ot` records into
 * numbered steps with op notation, the replicas' texts at a moment, and the comparison table.
 * Nothing here is measured or invented; every value comes from a run of the engines.
 */
import {
  isInsert,
  isRetain,
  randomScenario,
  SERVER,
  scenarios,
  type Comparison,
  type EngineName,
  type Operation,
  type RunResult,
  type Scenario,
  type TimelineEvent,
} from '@mergeline/ot';

// Scenario choice ---------------------------------------------------------------------------

export const RANDOM = 'random';
export type Choice =
  { readonly id: string } | { readonly id: typeof RANDOM; readonly seed: number };

/**
 * Short names for the picker. The accessible name starts with the same words and adds the
 * scenario's title, so "Same spot" can be spoken to select it and still says what it runs.
 */
const SHORT: Record<string, string> = {
  'concurrent-insert': 'Same spot',
  'insert-delete-overlap': 'Insert in delete',
  'offline-burst': 'Offline burst',
  'server-outage': 'Server outage',
  'flaky-network': 'Flaky network',
};

export interface PickerOption {
  readonly value: string;
  readonly label: string;
  readonly name: string;
}

function option(value: string, label: string, title: string): PickerOption {
  return { value, label, name: label === title ? label : `${label}: ${title}` };
}

export const PICKER_OPTIONS: readonly PickerOption[] = [
  ...scenarios.map((s) => option(s.id, SHORT[s.id] ?? s.title, s.title)),
  option(RANDOM, 'Random', 'scenario from a seed'),
];

export const DEFAULT_SEED = 42;
export const MAX_SEED = 0xffff_ffff;

/** A seed typed by the user, or `null` when it is not a whole number from 1 to 2^32 − 1. */
export function parseSeed(text: string): number | null {
  if (!/^\d{1,10}$/.test(text.trim())) return null;
  const seed = Number(text.trim());
  return seed >= 1 && seed <= MAX_SEED ? seed : null;
}

/** The scenario a choice stands for. Random scenarios are fully determined by their seed. */
export function scenarioOf(choice: Choice): Scenario {
  if (choice.id === RANDOM && 'seed' in choice) return randomScenario(choice.seed);
  return scenarios.find((s) => s.id === choice.id) ?? scenarios[0]!;
}

/** Reads `?scenario=…&seed=…`; anything unknown falls back to the first scenario. */
export function choiceFromSearch(search: string): Choice {
  const params = new URLSearchParams(search);
  const id = params.get('scenario');
  if (id === RANDOM)
    return { id: RANDOM, seed: parseSeed(params.get('seed') ?? '') ?? DEFAULT_SEED };
  if (id && scenarios.some((s) => s.id === id)) return { id };
  return { id: scenarios[0]!.id };
}

export function searchOf(choice: Choice): string {
  return 'seed' in choice ? `?scenario=${RANDOM}&seed=${choice.seed}` : `?scenario=${choice.id}`;
}

// Op notation --------------------------------------------------------------------------------

/** Text in double quotes with escapes, so spaces at the ends and line breaks stay visible. */
export const quote = (text: string) => JSON.stringify(text);

/**
 * `ins(4,"very ")`, `del(4,12)`. Several edits are listed left to right, each position counted in
 * the text the earlier ones left.
 */
export function formatOp(op: Operation): string {
  const parts: string[] = [];
  let at = 0;
  for (const component of op.components) {
    if (isRetain(component)) {
      at += component.retain;
    } else if (isInsert(component)) {
      parts.push(`ins(${at},${quote(component.insert)})`);
      at += component.insert.length;
    } else {
      // The cursor stays: the deleted characters are gone from the output.
      parts.push(`del(${at},${component.delete})`);
    }
  }
  return parts.length > 0 ? parts.join(', ') : 'noop';
}

/** Notation of a local edit event: `ins(12,"o")` or `del(4,12)`. */
export function formatEdit(event: TimelineEvent): string {
  const at = event.index ?? 0;
  if (event.inserted !== undefined) return `ins(${at},${quote(event.inserted)})`;
  return `del(${at},${event.removed?.length ?? 0})`;
}

/** `r3` or the range `r3–r5`. */
const revisions = (first: number, last: number) =>
  first === last ? `r${first}` : `r${first}–r${last}`;

// Steps --------------------------------------------------------------------------------------

export type Tone = 'wait' | 'fail';

export interface Flag {
  readonly tone: Tone;
  readonly word: string;
}

export interface MessageLine {
  readonly text: string;
  /** Lost on the wire, or never left because the connection was already broken. */
  readonly lost: boolean;
}

export interface Step {
  /** 1-based position in the column. */
  readonly n: number;
  /** Virtual time in milliseconds. */
  readonly t: number;
  readonly actor: string;
  /** Subject and verb, shown in bold. */
  readonly lead: string;
  /** The rest of the sentence; may be empty. */
  readonly text: string;
  /** Op notation; may be empty. */
  readonly code: string;
  readonly flag: Flag | null;
  /** Frames this step put on the wire. */
  readonly messages: readonly MessageLine[];
}

type Draft = Omit<Step, 'n' | 'messages'> & { messages: MessageLine[] };

/** `Server` for OT, `Relay` for the CRDT, the client id otherwise. */
export function actorName(engine: EngineName, actor: string): string {
  if (actor !== SERVER) return actor;
  return engine === 'ot' ? 'Server' : 'Relay';
}

/** The same inside a sentence: `the server`, `the relay`, or the client id. */
function peerName(engine: EngineName, actor: string): string {
  return actor === SERVER ? `the ${actorName(engine, actor).toLowerCase()}` : actor;
}

const plural = (n: number, word: string) =>
  `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

function sentence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const upper = trimmed[0]!.toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(upper) ? upper : `${upper}.`;
}

/** A sentence continuation: ends with a full stop, first letter left alone. */
function tail(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function messageLine(engine: EngineName, event: TimelineEvent): MessageLine {
  const peer = event.peer ?? '';
  const to = peer === SERVER ? actorName(engine, peer).toLowerCase() : peer;
  const name = event.message ?? 'frame';
  switch (event.status) {
    case 'dropped':
      return { text: `${name} → ${to} lost`, lost: true };
    case 'discarded':
      return { text: `${name} → ${to} not sent`, lost: true };
    default:
      return { text: `${name} → ${to} ${event.bytes ?? 0} B`, lost: false };
  }
}

function describe(
  result: RunResult,
  event: TimelineEvent,
  queued: TimelineEvent | undefined,
): Draft {
  const engine = result.engine;
  const name = actorName(engine, event.actor);
  const peer = peerName(engine, event.peer ?? '');
  const base = { t: event.t, actor: event.actor, flag: null, messages: [] as MessageLine[] };
  switch (event.kind) {
    case 'edit':
      return {
        ...base,
        lead: `${name} ${event.inserted !== undefined ? 'inserts' : 'deletes'}`,
        text: '',
        code: formatEdit(event),
        flag: queued ? queuedFlag(engine, queued) : null,
      };
    case 'transform': {
      const n = event.transforms ?? 0;
      const revision = event.revision ?? 0;
      const op = event.op ? formatOp(event.op) : '';
      if (n === 0) {
        return {
          ...base,
          lead: `${name} applies ${peer}'s op`,
          text: `as revision ${revision}.`,
          code: op ? `${op} → r${revision}` : '',
        };
      }
      const original = event.original ? formatOp(event.original) : '?';
      return {
        ...base,
        lead: `${name} transforms ${peer}'s op`,
        text: `against ${plural(n, 'concurrent op')} and stores it as revision ${revision}.`,
        code: `T(${original}, ${revisions(revision - n, revision - 1)}) = ${op} → r${revision}`,
      };
    }
    case 'receive': {
      if (engine === 'crdt') {
        const relay = event.actor === SERVER;
        // The size of the Yjs update itself; the frame that carried it is larger (see `messages`).
        return {
          ...base,
          lead: relay ? `${name} stores ${peer}'s update` : `${name} merges an update`,
          text: relay ? '' : `from ${peer}.`,
          code: `${relay ? 'store' : 'merge'} Yjs update, ${event.bytes ?? 0} B`,
        };
      }
      if (!event.op) {
        // The server already applied this op (a resend after a lost ack).
        return { ...base, lead: `${name} ignores`, text: `a duplicate op from ${peer}.`, code: '' };
      }
      const n = event.transforms ?? 0;
      const op = formatOp(event.op);
      const revision = event.revision ?? 0;
      return {
        ...base,
        lead: `${name} applies ${peer}'s op`,
        text:
          n === 0
            ? `from revision ${revision}.`
            : `after transforming it against ${plural(n, 'pending local op')}.`,
        code:
          n === 0
            ? `${op} · r${revision}`
            : `T(${event.original ? formatOp(event.original) : '?'}, pending) = ${op} · r${revision}`,
      };
    }
    case 'ack':
      return engine === 'ot'
        ? {
            ...base,
            lead: `${name}'s op is confirmed`,
            text: event.detail.includes('catch-up')
              ? `in the catch-up as revision ${event.revision ?? 0}.`
              : `as revision ${event.revision ?? 0}.`,
            code: `ack r${event.revision ?? 0}`,
          }
        : { ...base, lead: `${name}'s update is stored`, text: 'by the relay.', code: 'ack' };
    case 'offline':
      return { ...base, lead: `${name} goes offline`, text: '', code: '', flag: offline };
    case 'online':
      return { ...base, lead: `${name} is back online`, text: '', code: '' };
    case 'server-down':
      return { ...base, lead: `${name} goes down`, text: '', code: '', flag: down };
    case 'server-up':
      return { ...base, lead: `${name} is back up`, text: '', code: '' };
    case 'disconnect':
      return {
        ...base,
        lead: `${name} loses`,
        text: `the connection to ${peer}.`,
        code: '',
        flag: { tone: 'fail', word: 'disconnected' },
      };
    case 'checkpoint': {
      const checkpoint = result.checkpoints.find(
        (c) => c.t === event.t && c.label === event.detail,
      );
      const texts = checkpoint
        ? Object.entries(checkpoint.texts)
            .map(([id, text]) => `${id} ${quote(text)}`)
            .join(' · ')
        : '';
      return {
        ...base,
        lead: 'Checkpoint:',
        text: sentence(event.detail),
        code: texts,
        flag: checkpoint && !checkpoint.clientsAgree ? { tone: 'wait', word: 'differ' } : null,
      };
    }
    case 'connect': {
      // OT reports the welcome as a second connect event: "caught up to revision 3; ...".
      const caughtUp = /^caught up (.*)$/.exec(event.detail);
      return caughtUp
        ? { ...base, lead: `${name} is caught up`, text: tail(caughtUp[1] ?? ''), code: '' }
        : { ...base, lead: `${name} connects`, text: `to ${peer}.`, code: '' };
    }
    default:
      return { ...base, lead: name, text: tail(event.detail), code: '' };
  }
}

/** Why a local edit could not be sent yet, from the engine's own `queued` event. */
function queuedFlag(engine: EngineName, event: TimelineEvent): Flag {
  if (engine === 'crdt') return { tone: 'wait', word: 'kept locally' };
  const pending = /(\d+) pending/.exec(event.detail)?.[1];
  if (pending) return { tone: 'wait', word: `queued, ${pending} pending` };
  return { tone: 'wait', word: 'buffered' };
}

const offline: Flag = { tone: 'fail', word: 'offline' };
const down: Flag = { tone: 'fail', word: 'down' };

/**
 * Numbered steps of one run. Every timeline event becomes a step, except that `queued` events
 * mark the edit they belong to and `send` events are listed under the step that caused them, as
 * the engine recorded it (`cause`). Frames with no cause, such as the server's answer to Hello,
 * become steps of their own.
 */
export function buildSteps(result: RunResult): Step[] {
  const owned = new Map<number, TimelineEvent[]>();
  for (const event of result.timeline) {
    if (event.cause === undefined) continue;
    const list = owned.get(event.cause);
    if (list) list.push(event);
    else owned.set(event.cause, [event]);
  }

  const drafts: Draft[] = [];
  for (const event of result.timeline) {
    if (event.kind === 'queued') continue;
    if (event.kind === 'send') {
      if (event.cause !== undefined) continue;
      const line = messageLine(result.engine, event);
      drafts.push({
        t: event.t,
        actor: event.actor,
        lead: `${actorName(result.engine, event.actor)} sends`,
        text: '',
        code: line.text,
        flag: line.lost ? { tone: 'fail', word: event.status ?? 'lost' } : null,
        messages: [],
      });
      continue;
    }
    const mine = owned.get(event.id) ?? [];
    const draft = describe(
      result,
      event,
      mine.find((e) => e.kind === 'queued'),
    );
    for (const send of mine) {
      if (send.kind === 'send') draft.messages.push(messageLine(result.engine, send));
    }
    drafts.push(draft);
  }
  return drafts.map((draft, i) => ({ ...draft, n: i + 1 }));
}

/** Local edits the run applied: one per typed character, none for a delete with nothing left. */
export const appliedEdits = (run: RunResult) =>
  run.timeline.filter((event) => event.kind === 'edit').length;

/**
 * What a random scenario's script turned into. Its summary counts scripted actions, and a typed
 * run or a skipped delete makes the applied edits differ from that, possibly per engine.
 */
export function appliedEditsNote(comparison: Comparison): string {
  const ot = appliedEdits(comparison.ot);
  const crdt = appliedEdits(comparison.crdt);
  const counts =
    ot === crdt
      ? `${plural(ot, 'edit')} in both engines`
      : `${plural(ot, 'edit')} in OT and ${crdt.toLocaleString('en-US')} in the CRDT`;
  return `They applied ${counts}: typing is one edit per character, and a delete with nothing left to remove is skipped.`;
}

// Replica texts at a moment --------------------------------------------------------------------

export interface ReplicaText {
  readonly id: string;
  readonly name: string;
  readonly text: string;
}

export interface Snapshot {
  /** Clients first, in scenario order, then the server or relay. */
  readonly replicas: readonly ReplicaText[];
  /** All clients show the same text. */
  readonly clientsAgree: boolean;
  /** The clients and the server or relay show the same text. */
  readonly allAgree: boolean;
}

/**
 * Every replica's text after the events up to and including virtual time `t`
 * (`Infinity` for the end of the run), from the texts the timeline records.
 */
export function snapshotAt(scenario: Scenario, result: RunResult, t: number): Snapshot {
  const texts = new Map<string, string>([
    ...scenario.clients.map((c) => [c.id, scenario.initialText] as const),
    [SERVER, scenario.initialText],
  ]);
  for (const event of result.timeline) {
    if (event.t > t) break;
    if (event.text !== undefined) texts.set(event.actor, event.text);
  }
  const replicas = [...texts].map(([id, text]) => ({
    id,
    name: actorName(result.engine, id),
    text,
  }));
  const clients = replicas.filter((r) => r.id !== SERVER);
  const first = clients[0]?.text;
  const clientsAgree = clients.every((r) => r.text === first);
  return {
    replicas,
    clientsAgree,
    allAgree: clientsAgree && texts.get(SERVER) === first,
  };
}

/** Distinct virtual times at which either column has a step, ascending. */
export function stepTimes(...columns: readonly (readonly Step[])[]): number[] {
  return [...new Set(columns.flatMap((steps) => steps.map((s) => s.t)))].sort((a, b) => a - b);
}

// Comparison table ---------------------------------------------------------------------------

export interface Cell {
  /** The raw number behind the text, if there is one. */
  readonly value: number | null;
  readonly text: string;
  readonly note?: string;
}

export interface Row {
  readonly key: string;
  readonly label: string;
  readonly hint: string;
  readonly ot: Cell;
  readonly crdt: Cell;
}

const count = (value: number, note?: string): Cell =>
  note
    ? { value, text: value.toLocaleString('en-US'), note }
    : { value, text: value.toLocaleString('en-US') };

export const formatMs = (ms: number) => `${ms.toLocaleString('en-US')} ms`;

/** One row per measurement, both engines side by side. */
export function compareRows(comparison: Comparison): Row[] {
  const { ot, crdt } = comparison;
  const both = (pick: (run: RunResult) => Cell) => ({ ot: pick(ot), crdt: pick(crdt) });
  const same = ot.serverText === crdt.serverText;
  return [
    {
      key: 'messages',
      label: 'Messages',
      hint: 'Frames transmitted; lost and unsent ones are not counted',
      ...both((run) => {
        const missed = run.messages.attempted - run.messages.count;
        return count(
          run.messages.count,
          missed > 0 ? `of ${run.messages.attempted} tried` : undefined,
        );
      }),
    },
    {
      key: 'bytes',
      label: 'Wire bytes',
      hint: 'Encoded size of those frames, headers included',
      ...both((run) => count(run.messages.bytes)),
    },
    {
      key: 'server-transforms',
      label: 'Server transforms',
      hint: 'Operation pairs transformed by the server',
      ...both((run) => count(run.serverWork.transforms)),
    },
    {
      key: 'server-operations',
      label: 'Server operations',
      hint: 'OT: revisions in the history. CRDT: updates that changed the relay’s copy',
      ...both((run) => count(run.serverWork.operations)),
    },
    {
      key: 'client-transforms',
      label: 'Client transforms',
      hint: 'Operation pairs transformed on clients',
      ...both((run) => count(run.clientTransforms)),
    },
    {
      key: 'connections',
      label: 'Connections',
      hint: 'Opened over all links, reconnects included',
      ...both((run) => count(run.connections)),
    },
    {
      key: 'dropped',
      label: 'Dropped frames',
      hint: 'Lost on the wire; each one reset its connection',
      ...both((run) => count(run.dropped)),
    },
    {
      key: 'converged-at',
      label: 'Converged at',
      hint: 'Virtual time of the last visible change',
      ...both((run) =>
        run.convergedAt === null
          ? { value: null, text: 'Did not converge' }
          : { value: run.convergedAt, text: formatMs(run.convergedAt) },
      ),
    },
    {
      key: 'final-text',
      label: 'Final text',
      hint: 'Compared with the other engine',
      ...both(() =>
        same
          ? { value: null, text: 'Same in both' }
          : { value: null, text: 'Differs from the other' },
      ),
    },
  ];
}
