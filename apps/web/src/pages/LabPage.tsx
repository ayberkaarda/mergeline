import { type ReactNode, useEffect, useState, useSyncExternalStore } from 'react';
import { ClientPane } from '../lab/ClientPane';
import { CrdtClientPane } from '../lab/crdt/CrdtClientPane';
import { CrdtInspector } from '../lab/crdt/CrdtInspector';
import { CrdtLabSession } from '../lab/crdt/session';
import { crdtIncluded, loadCrdt } from '../lab/crdt/wasm';
import type { Verdict as LabVerdict } from '../lab/convergence';
import { Inspector } from '../lab/Inspector';
import { RelayLane, RelayStrip } from '../lab/RelayLane';
import { type Scenario, SCENARIOS, scenarioById } from '../lab/scenarios';
import { LabSession } from '../lab/session';
import { navigate, routePath } from '../router';
import { setTimelineHistory } from '../timeline/store';
import { Button, ConvergenceBadge, cx, Icon, Segmented, shortHash } from '../ui';

const FUZZ_STEPS = 100;

const CLIENT_COUNTS = [
  { value: '2', label: '2' },
  { value: '3', label: '3' },
  { value: '4', label: '4' },
] as const;

export type Engine = 'yjs' | 'mergeline';

const ENGINES = [
  { value: 'yjs', label: 'Yjs', name: 'Yjs engine' },
  { value: 'mergeline', label: 'Mergeline CRDT', name: 'Mergeline CRDT engine' },
] as const;

const ENGINE_PARAM = 'engine';

/** The engine named in the address (`/lab?engine=mergeline`), Yjs otherwise. */
function engineFromUrl(): Engine {
  return new URLSearchParams(window.location.search).get(ENGINE_PARAM) === 'mergeline'
    ? 'mergeline'
    : 'yjs';
}

function rememberEngine(engine: Engine): void {
  const url = new URL(window.location.href);
  if (engine === 'mergeline') url.searchParams.set(ENGINE_PARAM, engine);
  else url.searchParams.delete(ENGINE_PARAM);
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}`);
}

/**
 * The lab: two to four simulated clients editing one document side by side through an in-page
 * relay, each with its own network cable, latency and packet loss. The clients run on Yjs (the
 * editor's engine, rich text) or on the Mergeline CRDT (plain text).
 */
export function LabPage() {
  const [engine, setEngine] = useState<Engine>(engineFromUrl);
  // The scenario carries over when the engine changes.
  const [scenario, setScenario] = useState<Scenario>(() => SCENARIOS[0] as Scenario);
  const choose = (next: Engine) => {
    rememberEngine(next);
    setEngine(next);
  };
  const toggle = (busy: boolean) => (
    <Segmented
      label="Engine"
      options={ENGINES}
      value={engine}
      onChange={choose}
      disabled={busy}
      className="lab-engine"
    />
  );
  return engine === 'yjs' ? (
    <YjsLab scenario={scenario} onScenario={setScenario} toggle={toggle} />
  ) : (
    <MergelineLab scenario={scenario} onScenario={setScenario} toggle={toggle} />
  );
}

interface EngineLabProps {
  /** Scenario to start with. */
  readonly scenario: Scenario;
  readonly onScenario: (scenario: Scenario) => void;
  /** The engine switch, disabled while a run is going. */
  readonly toggle: (busy: boolean) => ReactNode;
}

function YjsLab({ scenario, onScenario, toggle }: EngineLabProps) {
  const [session] = useState(() => new LabSession());
  // Started on mount and stopped on unmount, so a remount (StrictMode) starts it over.
  useEffect(() => {
    session.load(scenario);
    return () => session.stop();
    // The starting scenario only matters on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  useEffect(() => onScenario(snapshot.scenario), [snapshot.scenario, onScenario]);
  const count = snapshot.replicas.length;
  const compact = count > 2;

  const panes = snapshot.replicas.map((replica) => (
    <ClientPane
      key={`${replica.replica.slot}-${replica.replica.clientId}`}
      session={session}
      snapshot={replica}
      compact={compact}
    />
  ));

  return (
    <main className="sc-main lab" aria-labelledby="lab-title">
      <LabToolbar
        session={session}
        snapshot={snapshot}
        toggle={toggle}
        onOpenTimeline={() => {
          setTimelineHistory(session.history.capture());
          navigate(routePath({ name: 'timeline' }));
        }}
      />
      <LabGrid snapshot={snapshot} panes={panes} />
      <Inspector
        recorder={session.inspector}
        slots={snapshot.replicas.map((replica) => replica.replica.slot).join('')}
        compact={compact}
      />
    </main>
  );
}

type ModuleState = 'loading' | 'ready' | 'missing' | 'failed';

/** Loads the WebAssembly CRDT; `missing` when this build of the app does not include it. */
function useCrdtModule(): ModuleState {
  const [state, setState] = useState<ModuleState>(crdtIncluded ? 'loading' : 'missing');
  useEffect(() => {
    if (!crdtIncluded) return;
    let live = true;
    loadCrdt().then(
      (loaded) => live && setState(loaded ? 'ready' : 'missing'),
      () => live && setState('failed'),
    );
    return () => {
      live = false;
    };
  }, []);
  return state;
}

function MergelineLab(props: EngineLabProps) {
  const crdt = useCrdtModule();
  if (crdt === 'ready') return <CrdtLab {...props} />;
  return (
    <main className="sc-main lab" aria-labelledby="lab-title">
      <div className="sc-labbar lab-bar">
        <h1 id="lab-title">Lab</h1>
        {props.toggle(false)}
      </div>
      <EngineNote />
      <p className="app-status" role={crdt === 'loading' ? undefined : 'alert'}>
        {crdt === 'loading'
          ? 'Loading the Mergeline CRDT…'
          : crdt === 'missing'
            ? 'This build of the app does not include the Mergeline CRDT: it was built without the Rust toolchain. Yjs is available.'
            : 'The Mergeline CRDT could not be loaded in this browser. Yjs is available.'}
      </p>
    </main>
  );
}

/** What the Mergeline engine is, and what it leaves out. */
function EngineNote() {
  return (
    <p className="lab-engine-note">
      <Icon name="relay" size="sm" />
      <span>
        <b>Mergeline CRDT, plain text only.</b> Each client runs its own WebAssembly replica of the
        Rust FugueMax CRDT and syncs through an in-page relay with the same frames as Yjs. No
        formatting, blocks, undo, presence carets or timeline on this engine.
      </span>
    </p>
  );
}

function CrdtLab({ scenario, onScenario, toggle }: EngineLabProps) {
  const [session] = useState(() => new CrdtLabSession());
  useEffect(() => {
    session.load(scenario);
    return () => session.stop();
    // The starting scenario only matters on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session]);
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
  useEffect(() => onScenario(snapshot.scenario), [snapshot.scenario, onScenario]);
  const count = snapshot.replicas.length;
  const compact = count > 2;

  const panes = snapshot.replicas.map((replica) => (
    <CrdtClientPane
      key={`${replica.replica.slot}-${replica.replica.clientId}`}
      session={session}
      snapshot={replica}
      compact={compact}
      baseline={snapshot.baseline}
    />
  ));

  return (
    <main className="sc-main lab lab--plain" aria-labelledby="lab-title">
      <LabToolbar session={session} snapshot={snapshot} toggle={toggle} />
      <EngineNote />
      <LabGrid snapshot={snapshot} panes={panes} />
      <CrdtInspector snapshot={snapshot} compact={compact} />
    </main>
  );
}

/** What the grid and the relay lane read, on either engine. */
type GridSnapshot = Parameters<typeof RelayLane>[0]['snapshot'];

function LabGrid({ snapshot, panes }: { snapshot: GridSnapshot; panes: ReactNode[] }) {
  const count = snapshot.replicas.length;
  return count === 2 ? (
    <div className="sc-lab2 lab-grid">
      {panes[0]}
      <RelayLane snapshot={snapshot} />
      {panes[1]}
    </div>
  ) : (
    <>
      <RelayStrip snapshot={snapshot} />
      <div className={cx('sc-lab4 lab-grid', count === 3 && 'lab-grid--3')}>{panes}</div>
    </>
  );
}

/** The toolbar's view of a session, on either engine. */
interface ToolbarSession {
  play(scenario?: Scenario): Promise<void>;
  reset(): void;
  fuzz(steps: number): Promise<void>;
  setClientCount(count: number): void;
}

interface ToolbarSnapshot {
  readonly scenario: Scenario;
  readonly replicas: readonly unknown[];
  readonly playing: boolean;
  readonly fuzz: { readonly done: number; readonly total: number } | null;
  readonly verdict: LabVerdict;
}

function LabToolbar({
  session,
  snapshot,
  toggle,
  onOpenTimeline,
}: {
  session: ToolbarSession;
  snapshot: ToolbarSnapshot;
  toggle: (busy: boolean) => ReactNode;
  /** Only the Yjs engine records a history the timeline can replay. */
  onOpenTimeline?: () => void;
}) {
  const busy = snapshot.playing || snapshot.fuzz !== null;
  return (
    <div className="sc-labbar lab-bar">
      <h1 id="lab-title">Lab</h1>
      {toggle(busy)}
      <label className="sc-select lab-select">
        <span>Scenario</span>
        <select
          value={snapshot.scenario.id}
          onChange={(event) => void session.play(scenarioById(event.target.value))}
        >
          {SCENARIOS.map((scenario) => (
            <option key={scenario.id} value={scenario.id}>
              {scenario.label}
            </option>
          ))}
        </select>
        <Icon name="chevronDown" size="sm" />
      </label>
      <Button
        variant="ghost"
        icon="play"
        disabled={busy}
        onClick={() => void session.play()}
        aria-label={snapshot.playing ? 'Playing scenario' : 'Play scenario'}
      >
        {snapshot.playing ? 'Playing…' : 'Play'}
      </Button>
      <span className="lab-bar__label" aria-hidden="true">
        Clients
      </span>
      <Segmented
        label="Clients"
        options={CLIENT_COUNTS}
        value={String(snapshot.replicas.length) as '2' | '3' | '4'}
        onChange={(value) => session.setClientCount(Number(value))}
        disabled={busy}
      />
      <span className="sc-spacer" />
      <Button variant="ghost" icon="refresh" onClick={() => session.reset()}>
        Reset
      </Button>
      {onOpenTimeline && (
        <Button variant="ghost" icon="timeline" onClick={onOpenTimeline}>
          Open in timeline
        </Button>
      )}
      <Button
        variant="primary"
        icon="fuzz"
        disabled={busy}
        onClick={() => void session.fuzz(FUZZ_STEPS)}
      >
        {snapshot.fuzz
          ? `Fuzzing ${snapshot.fuzz.done}/${snapshot.fuzz.total}`
          : `Run fuzz ×${FUZZ_STEPS}`}
      </Button>
      <Verdict verdict={snapshot.verdict} />
    </div>
  );
}

/** Convergence badge; the evidence cell fades in when the verdict or the hash changes. */
function Verdict({ verdict }: { verdict: LabVerdict }) {
  const key =
    verdict.state === 'converged'
      ? `c-${verdict.hash}`
      : verdict.state === 'diverged'
        ? `d-${verdict.hashes.map((replica) => replica.hash).join('-')}`
        : 's';
  const badge =
    verdict.state === 'converged' ? (
      <ConvergenceBadge state="converged" hash={verdict.hash} />
    ) : verdict.state === 'syncing' ? (
      <ConvergenceBadge state="syncing" inFlight={verdict.inFlight} />
    ) : (
      <ConvergenceBadge state="diverged" hashes={verdict.hashes} />
    );
  return (
    <div
      className="lab-verdict"
      key={key}
      data-state={verdict.state}
      data-hash={verdict.state === 'converged' ? shortHash(verdict.hash) : undefined}
    >
      {badge}
    </div>
  );
}
