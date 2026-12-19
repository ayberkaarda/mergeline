import {
  Node,
  Scheduler,
  seededRandom,
  streamSeed,
  VirtualLink,
  type Port,
  type SendStatus,
} from './network.js';
import type { Operation } from './operation.js';
import type { Position, Scenario, ScenarioStep } from './scenario.js';

export type EngineName = 'ot' | 'crdt';

/** Id of the server (OT) or relay (CRDT) in timelines and checkpoints. */
export const SERVER = 'server';

export type TimelineKind =
  /** A local edit was applied. */
  | 'edit'
  /** A local edit could not be sent yet and waits (OT: pending/buffer; CRDT: none). */
  | 'queued'
  | 'send'
  /** A remote change was integrated: an OT op (possibly transformed) or a CRDT update merged. */
  | 'receive'
  /** The OT server transformed a submitted op against concurrent history. */
  | 'transform'
  | 'ack'
  | 'connect'
  | 'disconnect'
  | 'offline'
  | 'online'
  | 'server-down'
  | 'server-up'
  | 'checkpoint';

export interface TimelineEvent {
  /** Position in the run's timeline, from 0; {@link TimelineEvent.cause} refers to it. */
  id: number;
  /** Virtual time in milliseconds. */
  t: number;
  engine: EngineName;
  /** Client id or {@link SERVER}. */
  actor: string;
  kind: TimelineKind;
  /** The other end of a message or connection. */
  peer?: string;
  /** Protocol message type for `send` events, e.g. `submit`, `broadcast`, `update`. */
  message?: string;
  /** For `send` events: whether the frame went out, was lost, or hit a broken connection. */
  status?: SendStatus;
  /** For `edit` events: where the edit happened, and the text inserted or removed. */
  index?: number;
  inserted?: string;
  removed?: string;
  /**
   * OT `transform` and `receive` events: the operation as this actor applied it, the operation as
   * it arrived (only when it had to be transformed), and the server revision it became.
   */
  op?: Operation;
  original?: Operation;
  revision?: number;
  bytes?: number;
  /** Operation pairs transformed for this event (OT). */
  transforms?: number;
  /**
   * For `send` and `queued` events: the id of the event that produced them, recorded by the same
   * actor while handling the same delivery or scenario step (an edit, a received op, an ack, a
   * connect). Missing when that handling recorded nothing else, e.g. the server answering Hello.
   */
  cause?: number;
  /** Human-readable description. */
  detail: string;
  /** The actor's text after the event, for edits and received changes. */
  text?: string;
}

export interface Checkpoint {
  t: number;
  label: string;
  texts: Record<string, string>;
  serverText: string;
  /** Whether all clients show the same text (the server may lag behind). */
  clientsAgree: boolean;
}

export interface MessageStats {
  /** Frames put on the wire, and their bytes. */
  count: number;
  bytes: number;
  /** Frames the protocols tried to send: `count + dropped + discarded`. */
  attempted: number;
  /** Frames lost on the wire (each reset its connection). */
  dropped: number;
  /** Frames sent on an already broken connection; they never left. */
  discarded: number;
  /** Transmitted frames and bytes per message type. */
  byType: Record<string, { count: number; bytes: number }>;
}

export interface RunResult {
  engine: EngineName;
  scenarioId: string;
  timeline: TimelineEvent[];
  finalTexts: Record<string, string>;
  /** OT: the server's authoritative document. CRDT: the relay's copy. */
  serverText: string;
  /** All clients and the server ended with the same text. */
  converged: boolean;
  /** When the visible text of any replica (server included) last changed, if the run converged. */
  convergedAt: number | null;
  /** Local changes not yet confirmed per client: OT's in-flight and buffered ops (0, 1 or 2). */
  pendingAtEnd: Record<string, number>;
  /** Virtual time when the last event ran. */
  endTime: number;
  checkpoints: Checkpoint[];
  messages: MessageStats;
  serverWork: {
    /** Operation pairs the server transformed (always 0 for the CRDT relay). */
    transforms: number;
    /** OT: operations appended to the history. CRDT: updates that changed the relay's copy. */
    operations: number;
  };
  /** Operation pairs transformed on clients (always 0 for the CRDT). */
  clientTransforms: number;
  /** Connections opened over all links, reconnects included. */
  connections: number;
  /** Frames lost on all links (each one reset its connection). */
  dropped: number;
}

export interface Comparison {
  scenario: Scenario;
  ot: RunResult;
  crdt: RunResult;
}

/** A client document as the driver sees it. */
export interface Replica {
  text(): string;
  insert(index: number, text: string): void;
  delete(index: number, length: number): void;
}

export interface EngineInstance {
  replicas: Map<string, Replica>;
  serverText(): string;
  serverWork(): RunResult['serverWork'];
  clientTransforms(): number;
  pending(): Record<string, number>;
}

export interface EngineContext {
  scenario: Scenario;
  scheduler: Scheduler;
  /** Each client's link to the server; the client is end `a`, the server end `b`. */
  serverLinks: Map<string, VirtualLink>;
  /** Client-to-client links (empty for engines that cannot use them). */
  peerLinks: VirtualLink[];
  recorder: Recorder;
  /** An independent, seeded random stream for `label` (e.g. ids per client). */
  random(label: string): () => number;
}

export interface EngineDefinition {
  name: EngineName;
  /** Whether the engine can sync over {@link Scenario.peerLinks}. */
  usesPeerLinks: boolean;
  create(context: EngineContext): EngineInstance;
}

/** Collects the timeline and message counters of one run. */
export class Recorder {
  readonly timeline: TimelineEvent[] = [];
  readonly messages: MessageStats = {
    count: 0,
    bytes: 0,
    attempted: 0,
    dropped: 0,
    discarded: 0,
    byType: {},
  };
  lastChange = 0;
  readonly #texts = new Map<string, string>();
  /** Scheduler task the two fields below belong to. */
  #task = -1;
  /** Per actor, the latest event of the current task that frames can belong to. */
  readonly #causes = new Map<string, number>();
  /** Frames and queue notes of the current task recorded before the event that caused them. */
  #waiting: TimelineEvent[] = [];

  constructor(
    readonly engine: EngineName,
    readonly scheduler: Scheduler,
  ) {}

  /**
   * Records an event. Everything one scheduler task records is caused by the delivery or scenario
   * step that task handles, so a `send` or `queued` event belongs to the event of the same actor
   * in the same task: the latest one before it, or, when a protocol sends before it records what
   * happened (a client resends its buffer, then reports the ack), the first one after it.
   */
  event(event: Omit<TimelineEvent, 'id' | 't' | 'engine'>): void {
    if (this.scheduler.task !== this.#task) {
      this.#task = this.scheduler.task;
      this.#causes.clear();
      this.#waiting = [];
    }
    const recorded: TimelineEvent = {
      id: this.timeline.length,
      t: this.scheduler.now,
      engine: this.engine,
      ...event,
    };
    if (event.kind === 'send' || event.kind === 'queued') {
      const cause = this.#causes.get(event.actor);
      if (cause === undefined) this.#waiting.push(recorded);
      else recorded.cause = cause;
    } else {
      this.#causes.set(event.actor, recorded.id);
      this.#waiting = this.#waiting.filter((early) => {
        if (early.actor !== event.actor) return true;
        early.cause = recorded.id;
        return false;
      });
    }
    this.timeline.push(recorded);
  }

  /** Reports `actor`'s visible text; only an actual change moves {@link lastChange}. */
  text(actor: string, text: string): void {
    const before = this.#texts.get(actor);
    this.#texts.set(actor, text);
    if (before !== undefined && before !== text) this.lastChange = this.scheduler.now;
  }

  /** Sends `frame` on `port` and records the outcome. */
  send(port: Port, actor: string, peer: string, message: string, frame: Uint8Array): void {
    const status = port.send(frame);
    this.messages.attempted++;
    if (status === 'transmitted') {
      this.messages.count++;
      this.messages.bytes += frame.length;
      const entry = (this.messages.byType[message] ??= { count: 0, bytes: 0 });
      entry.count++;
      entry.bytes += frame.length;
    } else {
      this.messages[status]++;
    }
    this.event({
      actor,
      kind: 'send',
      peer,
      message,
      bytes: frame.length,
      status,
      detail:
        status === 'transmitted'
          ? `${message} → ${peer} (${frame.length} B)`
          : `${message} → ${peer} ${status} (${frame.length} B)`,
    });
  }
}

export interface RunOptions {
  /** Upper bound on scheduler tasks, to stop runaway runs. */
  maxTasks?: number;
}

const isHigh = (code: number | undefined) => code !== undefined && code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number | undefined) => code !== undefined && code >= 0xdc00 && code <= 0xdfff;

/** True when `index` falls between the two halves of a surrogate pair. */
function splitsPair(text: string, index: number): boolean {
  return isHigh(text.charCodeAt(index - 1)) && isLow(text.charCodeAt(index));
}

/** Resolves a position against `text`, clamped and moved off the middle of a surrogate pair. */
function resolve(position: Position, text: string): number {
  const index = position === 'end' ? text.length : Math.min(Math.max(0, position), text.length);
  return splitsPair(text, index) ? index - 1 : index;
}

/** Expands `type` steps into one insert per character. */
function expand(steps: readonly ScenarioStep[]): ScenarioStep[] {
  const out: ScenarioStep[] = [];
  for (const step of steps) {
    if (step.kind !== 'type') {
      out.push(step);
      continue;
    }
    const interval = step.intervalMs ?? 50;
    // One step per code point; positions advance by UTF-16 length so pairs stay together.
    let offset = 0;
    [...step.text].forEach((char, i) => {
      const index = step.index === 'end' ? 'end' : step.index + offset;
      offset += char.length;
      out.push({
        at: step.at + i * interval,
        kind: 'insert',
        client: step.client,
        index,
        text: char,
      });
    });
  }
  // Stable sort keeps the scenario's order for steps at the same time.
  return out.sort((x, y) => x.at - y.at);
}

/** Runs a scenario against one engine and returns its timeline and measurements. */
export function runWith(
  definition: EngineDefinition,
  scenario: Scenario,
  options: RunOptions = {},
): RunResult {
  const scheduler = new Scheduler();
  const seed = scenario.seed ?? 1;
  // Independent streams per link and per purpose: extra traffic on one link must not shift the
  // jitter and loss of another, nor the ids an engine draws.
  const random = (label: string) => seededRandom(streamSeed(seed, label));
  const recorder = new Recorder(definition.name, scheduler);
  const serverNode = new Node(SERVER);
  const nodes = new Map(scenario.clients.map((c) => [c.id, new Node(c.id)]));
  const serverLinks = new Map(
    scenario.clients.map((c) => [
      c.id,
      new VirtualLink(scheduler, nodes.get(c.id)!, serverNode, random(`link:${c.id}`), c.link),
    ]),
  );
  const peerLinks = definition.usesPeerLinks
    ? (scenario.peerLinks ?? []).map((p) => {
        const a = nodes.get(p.a);
        const b = nodes.get(p.b);
        if (!a || !b) throw new Error(`peer link ${p.a}–${p.b} names an unknown client`);
        return new VirtualLink(scheduler, a, b, random(`peer:${p.a}:${p.b}`), p.link);
      })
    : [];
  for (const actor of [SERVER, ...nodes.keys()]) recorder.text(actor, scenario.initialText);
  const engine = definition.create({
    scenario,
    scheduler,
    serverLinks,
    peerLinks,
    recorder,
    random,
  });
  const checkpoints: Checkpoint[] = [];
  const texts = () =>
    Object.fromEntries([...engine.replicas].map(([id, replica]) => [id, replica.text()]));

  for (const step of expand(scenario.steps)) {
    scheduler.at(step.at, () => {
      switch (step.kind) {
        case 'insert': {
          const replica = replicaOf(engine, step.client);
          const index = resolve(step.index, replica.text());
          replica.insert(index, step.text);
          recorder.text(step.client, replica.text());
          recorder.event({
            actor: step.client,
            kind: 'edit',
            detail: `insert ${JSON.stringify(step.text)} at ${index}`,
            index,
            inserted: step.text,
            text: replica.text(),
          });
          break;
        }
        case 'delete': {
          const replica = replicaOf(engine, step.client);
          const before = replica.text();
          const index = resolve(step.index, before);
          let end = Math.min(index + step.length, before.length);
          if (splitsPair(before, end)) end++;
          const count = end - index;
          if (count <= 0) break;
          replica.delete(index, count);
          recorder.text(step.client, replica.text());
          recorder.event({
            actor: step.client,
            kind: 'edit',
            detail: `delete ${count} at ${index}`,
            index,
            removed: before.slice(index, end),
            text: replica.text(),
          });
          break;
        }
        case 'offline':
        case 'online': {
          // A step that sets the state the node is already in (random scenarios end by putting
          // everyone online) still refreshes its links but is not reported as a transition.
          const node = nodeOf(nodes, step.client);
          const changes = node.up !== (step.kind === 'online');
          node.setUp(step.kind === 'online');
          if (changes) {
            recorder.event({
              actor: step.client,
              kind: step.kind,
              detail: `${step.client} ${step.kind}`,
            });
          }
          break;
        }
        case 'conditions':
          serverLinks.get(step.client)?.set(step.conditions);
          break;
        case 'server-down':
        case 'server-up': {
          const changes = serverNode.up !== (step.kind === 'server-up');
          serverNode.setUp(step.kind === 'server-up');
          if (changes) {
            recorder.event({ actor: SERVER, kind: step.kind, detail: step.kind.replace('-', ' ') });
          }
          break;
        }
        case 'checkpoint': {
          const snapshot = texts();
          const values = Object.values(snapshot);
          const clientsAgree = values.every((v) => v === values[0]);
          checkpoints.push({
            t: scheduler.now,
            label: step.label,
            texts: snapshot,
            serverText: engine.serverText(),
            clientsAgree,
          });
          recorder.event({ actor: SERVER, kind: 'checkpoint', detail: step.label });
          break;
        }
        case 'type':
          throw new Error('unreachable: type steps are expanded');
      }
    });
  }

  scheduler.run(Infinity, options.maxTasks);

  const links = [...serverLinks.values(), ...peerLinks];
  const finalTexts = texts();
  const serverText = engine.serverText();
  const converged = Object.values(finalTexts).every((t) => t === serverText);
  return {
    engine: definition.name,
    scenarioId: scenario.id,
    timeline: recorder.timeline,
    finalTexts,
    serverText,
    converged,
    convergedAt: converged ? recorder.lastChange : null,
    pendingAtEnd: engine.pending(),
    endTime: scheduler.now,
    checkpoints,
    messages: recorder.messages,
    serverWork: engine.serverWork(),
    clientTransforms: engine.clientTransforms(),
    connections: links.reduce((sum, link) => sum + link.stats.connections, 0),
    dropped: links.reduce((sum, link) => sum + link.stats.dropped, 0),
  };
}

function replicaOf(engine: EngineInstance, id: string): Replica {
  const replica = engine.replicas.get(id);
  if (!replica) throw new Error(`unknown client ${id}`);
  return replica;
}

function nodeOf(nodes: Map<string, Node>, id: string): Node {
  const node = nodes.get(id);
  if (!node) throw new Error(`unknown client ${id}`);
  return node;
}
