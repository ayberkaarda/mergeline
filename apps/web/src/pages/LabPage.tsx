import { useEffect, useState, useSyncExternalStore } from 'react';
import { ClientPane } from '../lab/ClientPane';
import { Inspector } from '../lab/Inspector';
import { RelayLane, RelayStrip } from '../lab/RelayLane';
import { SCENARIOS, scenarioById } from '../lab/scenarios';
import { LabSession, type LabSnapshot } from '../lab/session';
import { navigate, routePath } from '../router';
import { setTimelineHistory } from '../timeline/store';
import { Button, ConvergenceBadge, cx, Icon, Segmented, shortHash } from '../ui';

const FUZZ_STEPS = 100;

const CLIENT_COUNTS = [
  { value: '2', label: '2' },
  { value: '3', label: '3' },
  { value: '4', label: '4' },
] as const;

/**
 * The lab: two to four simulated clients editing one document side by side through an in-page
 * relay, each with its own network cable, latency and packet loss.
 */
export function LabPage() {
  const [session] = useState(() => new LabSession());
  // Started on mount and stopped on unmount, so a remount (StrictMode) starts it over.
  useEffect(() => {
    session.start();
    return () => session.stop();
  }, [session]);
  return <Lab session={session} />;
}

function Lab({ session }: { session: LabSession }) {
  const snapshot = useSyncExternalStore(session.subscribe, session.getSnapshot);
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
      <LabToolbar session={session} snapshot={snapshot} />
      {count === 2 ? (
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
      )}
      <Inspector
        recorder={session.inspector}
        slots={snapshot.replicas.map((replica) => replica.replica.slot).join('')}
        compact={compact}
      />
    </main>
  );
}

function LabToolbar({ session, snapshot }: { session: LabSession; snapshot: LabSnapshot }) {
  const busy = snapshot.playing || snapshot.fuzz !== null;
  return (
    <div className="sc-labbar lab-bar">
      <h1 id="lab-title">Lab</h1>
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
      <Button
        variant="ghost"
        icon="timeline"
        onClick={() => {
          setTimelineHistory(session.history.capture());
          navigate(routePath({ name: 'timeline' }));
        }}
      >
        Open in timeline
      </Button>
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
      <Verdict snapshot={snapshot} />
    </div>
  );
}

/** Convergence badge; the evidence cell fades in when the verdict or the hash changes. */
function Verdict({ snapshot }: { snapshot: LabSnapshot }) {
  const verdict = snapshot.verdict;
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
