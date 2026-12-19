import {
  compareScenario,
  SERVER,
  type Comparison as ComparisonResult,
  type RunResult,
  type Scenario,
} from '@mergeline/ot';
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  appliedEditsNote,
  buildSteps,
  choiceFromSearch,
  compareRows,
  DEFAULT_SEED,
  formatMs,
  MAX_SEED,
  parseSeed,
  PICKER_OPTIONS,
  quote,
  RANDOM,
  scenarioOf,
  searchOf,
  snapshotAt,
  stepTimes,
  type Choice,
  type Row,
  type Step,
} from '../compare/model';
import { routePath } from '../router';
import { Button, ClientChip, Field, Range, Segmented, slotAt, StatusPill, cx } from '../ui';

/** Real time between two moments while the comparison replays. */
const PLAY_INTERVAL_MS = 700;

/**
 * OT vs CRDT: one scenario run through `@mergeline/ot`'s OT engine and through Yjs on the same
 * simulated network, shown as two columns of steps and a table of measurements. Runs are
 * synchronous and take a few milliseconds, so they happen right here on the main thread.
 */
export function ComparePage() {
  const [choice, setChoice] = useState<Choice>(() => choiceFromSearch(window.location.search));
  // The seed that runs: the field may hold something invalid meanwhile, and coming back to Random
  // from another scenario shows this seed again.
  const [lastSeed, setLastSeed] = useState(() => ('seed' in choice ? choice.seed : DEFAULT_SEED));
  const [seedText, setSeedText] = useState(() => String(lastSeed));
  const seedValid = parseSeed(seedText) !== null;

  const choose = (next: Choice) => {
    setChoice(next);
    if ('seed' in next) setLastSeed(next.seed);
    window.history.replaceState(null, '', `${routePath({ name: 'compare' })}${searchOf(next)}`);
  };
  const pick = (id: string) => {
    if (id !== RANDOM) return choose({ id });
    setSeedText(String(lastSeed));
    choose({ id: RANDOM, seed: lastSeed });
  };
  const typeSeed = (text: string) => {
    setSeedText(text);
    const parsed = parseSeed(text);
    if (parsed !== null) choose({ id: RANDOM, seed: parsed });
  };
  const rollSeed = () => {
    const next = 1 + Math.floor(Math.random() * MAX_SEED);
    setSeedText(String(next));
    choose({ id: RANDOM, seed: next });
  };

  const scenario = useMemo(() => scenarioOf(choice), [choice]);
  const comparison = useMemo(() => compareScenario(scenario), [scenario]);
  const random = choice.id === RANDOM;

  return (
    <div className="sc-pagewrap cmp">
      <main className="sc-pageinner cmp__inner" aria-labelledby="cmp-title">
        <div className="sc-pagehead">
          <div className="cmp__intro">
            <h1 id="cmp-title">OT vs CRDT</h1>
            <p>
              {scenario.summary} Starting from{' '}
              {scenario.initialText ? (
                // Exactly as the edits see it: offsets count the trailing space or line break.
                <code className="cmp__base" data-testid="base-text">
                  {quote(scenario.initialText)}
                </code>
              ) : (
                'an empty document'
              )}
              , both engines run the same script on the same simulated network, here in your
              browser.
              {random && ` ${appliedEditsNote(comparison)}`}
            </p>
          </div>
        </div>

        <Comparison
          scenario={scenario}
          comparison={comparison}
          picker={
            <div className="cmp__picker">
              <Segmented
                label="Scenario"
                mode="radio"
                className="cmp__seg"
                options={PICKER_OPTIONS}
                value={choice.id}
                onChange={pick}
              />
              {random && (
                <div className="cmp__seed">
                  <Field
                    label="Seed"
                    mono
                    inputMode="numeric"
                    autoComplete="off"
                    spellCheck={false}
                    value={seedText}
                    onChange={(event) => typeSeed(event.target.value)}
                    error={
                      seedValid
                        ? undefined
                        : `A whole number from 1 to ${MAX_SEED}. Seed ${lastSeed} is still shown.`
                    }
                  />
                  <Button variant="ghost" size="sm" icon="refresh" onClick={rollSeed}>
                    New seed
                  </Button>
                </div>
              )}
            </div>
          }
        />
      </main>
    </div>
  );
}

function Comparison({
  scenario,
  comparison,
  picker,
}: {
  readonly scenario: Scenario;
  readonly comparison: ComparisonResult;
  readonly picker: ReactNode;
}) {
  const otSteps = useMemo(() => buildSteps(comparison.ot), [comparison]);
  const crdtSteps = useMemo(() => buildSteps(comparison.crdt), [comparison]);
  const times = useMemo(() => stepTimes(otSteps, crdtSteps), [otSteps, crdtSteps]);
  const rows = useMemo(() => compareRows(comparison), [comparison]);

  const last = Math.max(0, times.length - 1);
  // The moment shown, as an index into `times`; the last one shows the whole run. A new scenario
  // starts over at its end (state is reset during render, not remounted, so the picker and the
  // seed field keep focus).
  const runKey = `${scenario.id}:${scenario.seed ?? ''}`;
  const [view, setView] = useState({ runKey, index: last, playing: false });
  if (view.runKey !== runKey) setView({ runKey, index: last, playing: false });
  const index = view.runKey === runKey ? Math.min(view.index, last) : last;
  const playing = view.runKey === runKey && view.playing;
  const follow = useRef(false);
  const at = times[index] ?? 0;
  const atEnd = index >= last;

  const go = (next: number, play = false) => {
    follow.current = true;
    setView({ runKey, index: Math.min(Math.max(0, next), last), playing: play });
  };
  const replay = () => {
    if (playing) setView({ runKey, index, playing: false });
    else go(atEnd ? 0 : index, true);
  };

  useEffect(() => {
    if (!playing) return;
    const timer = window.setTimeout(() => {
      follow.current = true;
      setView({ runKey, index: Math.min(index + 1, last), playing: index + 1 < last });
    }, PLAY_INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [playing, index, last, runKey]);

  const valueText = (i: number) => `${formatMs(times[i] ?? 0)} · ${i + 1} of ${times.length}`;

  return (
    <>
      <div className="cmp__bar">
        {picker}
        <div className="cmp__steps" role="group" aria-label="Step through the run">
          <Button
            iconOnly
            icon="stepBack"
            aria-label="Previous moment"
            disabled={index === 0}
            onClick={() => go(index - 1)}
          />
          <Button
            iconOnly
            icon="stepForward"
            aria-label="Next moment"
            disabled={atEnd}
            onClick={() => go(index + 1)}
          />
          <Range
            label="Virtual time"
            className="cmp__range"
            min={0}
            max={last}
            value={index}
            format={valueText}
            onChange={(value) => go(value)}
          />
          <Button variant="primary" icon={playing ? 'pause' : 'play'} onClick={replay}>
            {playing ? 'Pause' : 'Replay'}
          </Button>
        </div>
      </div>

      <div className="sc-grid2 cmp__columns">
        <Column
          id="cmp-ot"
          title="Operational transformation"
          tag="central server"
          blurb="Operations are positions. A server puts them in one order and rewrites late ones so they still mean what their author meant."
          scenario={scenario}
          run={comparison.ot}
          steps={otSteps}
          at={at}
          atEnd={atEnd}
          follow={follow}
          index={index}
        />
        <Column
          id="cmp-crdt"
          title="CRDT (Yjs, YATA)"
          tag="no ordering server"
          blurb="Characters are items with ids and neighbours. Any replica can merge any set of updates in any order and get the same result."
          scenario={scenario}
          run={comparison.crdt}
          steps={crdtSteps}
          at={at}
          atEnd={atEnd}
          follow={follow}
          index={index}
        />
      </div>

      <MeasureTable rows={rows} />
    </>
  );
}

interface ColumnProps {
  readonly id: string;
  readonly title: string;
  readonly tag: string;
  readonly blurb: string;
  readonly scenario: Scenario;
  readonly run: RunResult;
  readonly steps: readonly Step[];
  readonly at: number;
  readonly atEnd: boolean;
  /** Set when the user stepped: the list then scrolls to the newest visible step. */
  readonly follow: { current: boolean };
  readonly index: number;
}

function Column({
  id,
  title,
  tag,
  blurb,
  scenario,
  run,
  steps,
  at,
  atEnd,
  follow,
  index,
}: ColumnProps) {
  const list = useRef<HTMLOListElement>(null);
  const visible = useMemo(() => steps.filter((s) => s.t <= at), [steps, at]);
  const snapshot = useMemo(() => snapshotAt(scenario, run, at), [scenario, run, at]);

  useEffect(() => {
    if (follow.current && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [index, follow]);

  return (
    <section className="sc-card cmp-col" aria-labelledby={`${id}-title`} data-engine={run.engine}>
      <div className="cmp-col__head">
        <h2 id={`${id}-title`} className="cmp-col__title">
          {title}
        </h2>
        <span className="sc-tag cmp-col__tag">{tag}</span>
        <span className="sc-spacer" />
        <span className="cmp-col__count ml-mono" data-testid={`${run.engine}-step-count`}>
          {visible.length === steps.length
            ? `${steps.length} steps`
            : `${visible.length} of ${steps.length} steps`}
        </span>
      </div>
      <p className="cmp-col__blurb">{blurb}</p>
      <ol
        ref={list}
        className="cmp-col__list"
        aria-labelledby={`${id}-title`}
        // Scrollable, so it has to be reachable by keyboard.
        tabIndex={0}
      >
        {visible.length === 0 && (
          <li className="cmp-col__none">Nothing has happened yet at {formatMs(at)}.</li>
        )}
        {visible.map((step) => (
          <StepItem key={step.n} step={step} />
        ))}
      </ol>
      <Result scenario={scenario} run={run} at={at} atEnd={atEnd} snapshot={snapshot} />
    </section>
  );
}

function StepItem({ step }: { readonly step: Step }) {
  return (
    <li className="sc-step cmp-step" data-actor={step.actor}>
      <span className="sc-step__n" aria-hidden="true">
        {step.n}
      </span>
      <div className="sc-step__t">
        <b>{step.lead}</b>
        {step.text && ` ${step.text}`}
        {(step.code || step.flag) && (
          <code className="sc-step__code">
            {step.code}
            {step.flag && (
              <span className={cx('cmp-flag', `cmp-flag--${step.flag.tone}`)}>
                {step.code ? ' · ' : ''}
                {step.flag.word}
              </span>
            )}
          </code>
        )}
        {step.messages.length > 0 && (
          <span className="cmp-step__msgs">
            {/* Frame sizes on the wire, headers included; not the size of the change inside. */}
            <span className="cmp-step__msgs-lead">Frames: </span>
            {step.messages.map((m, i) => (
              <span key={i} className={cx(m.lost && 'cmp-step__lost')}>
                {i > 0 && ' · '}
                {m.text}
              </span>
            ))}
          </span>
        )}
      </div>
      <span className="cmp-step__time">{formatMs(step.t)}</span>
    </li>
  );
}

function Result({
  scenario,
  run,
  at,
  atEnd,
  snapshot,
}: {
  readonly scenario: Scenario;
  readonly run: RunResult;
  readonly at: number;
  readonly atEnd: boolean;
  readonly snapshot: ReturnType<typeof snapshotAt>;
}) {
  const server = run.engine === 'ot' ? 'server' : 'relay';
  const slot = (replicaId: string) => slotAt(scenario.clients.findIndex((c) => c.id === replicaId));
  const verdict = snapshot.allAgree
    ? { tone: 'ok' as const, word: atEnd ? 'Converged' : 'All agree' }
    : atEnd
      ? { tone: 'fail' as const, word: 'Diverged' }
      : {
          tone: 'wait' as const,
          word: snapshot.clientsAgree ? 'Server behind' : 'Replicas differ',
        };
  return (
    <div className="sc-result cmp-result" data-testid={`${run.engine}-result`}>
      <div className="cmp-result__head">
        <span className="sc-card__label">
          {atEnd ? 'Result' : `At ${formatMs(at)}`}
          {snapshot.allAgree ? ' on every replica' : ''}
        </span>
        <StatusPill tone={verdict.tone}>{verdict.word}</StatusPill>
      </div>
      {snapshot.allAgree ? (
        <Text value={snapshot.replicas[0]?.text ?? ''} />
      ) : (
        <dl className="cmp-result__rows">
          {snapshot.replicas.map((replica) => (
            <div key={replica.id} className="cmp-result__row">
              <dt>
                {replica.id === SERVER ? (
                  <span className="cmp-result__srv">{replica.name}</span>
                ) : (
                  <ClientChip slot={slot(replica.id)} letter={replica.id} size="sm" />
                )}
                <span className="ml-visually-hidden">
                  {replica.id === SERVER ? '' : `Client ${replica.id}`}
                </span>
              </dt>
              <dd>
                <Text value={replica.text} />
              </dd>
            </div>
          ))}
        </dl>
      )}
      <span className="ml-faint cmp-result__note">
        {atEnd
          ? run.convergedAt === null
            ? `The clients and the ${server} ended with different texts.`
            : `Converged at ${formatMs(run.convergedAt)}; the run ended at ${formatMs(run.endTime)}.`
          : snapshot.allAgree
            ? `Every client and the ${server} show the same text at this moment.`
            : snapshot.clientsAgree
              ? `The clients agree; the ${server} has not caught up yet.`
              : 'The clients show different texts at this moment.'}
      </span>
    </div>
  );
}

function Text({ value }: { readonly value: string }) {
  return value ? (
    <div className="ml-doc cmp-text">{value}</div>
  ) : (
    <div className="ml-doc cmp-text cmp-text--empty">Empty</div>
  );
}

function MeasureTable({ rows }: { readonly rows: readonly Row[] }) {
  const captionId = useId();
  return (
    <section
      className="sc-card sc-scrollx cmp-table"
      aria-labelledby={captionId}
      // Scrolls sideways on narrow screens, so it has to be reachable by keyboard.
      tabIndex={0}
    >
      <table className="sc-table">
        <caption id={captionId} className="cmp-table__caption">
          Measured in this run
        </caption>
        <thead>
          <tr>
            <th scope="col" className="cmp-table__measure">
              <span className="ml-visually-hidden">Measure</span>
            </th>
            <th scope="col">OT</th>
            <th scope="col">CRDT</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} data-row={row.key}>
              <th scope="row">
                {row.label}
                <span className="cmp-table__hint">{row.hint}</span>
              </th>
              {(['ot', 'crdt'] as const).map((engine) => {
                const cell = row[engine];
                return (
                  <td
                    key={engine}
                    data-engine={engine}
                    data-value={cell.value ?? undefined}
                    className={cx(cell.value !== null && 'cmp-table__num')}
                  >
                    {cell.text}
                    {cell.note && <span className="cmp-table__note"> {cell.note}</span>}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
