import { CONTENT_FIELD, YjsDocument } from '@mergeline/editor';
import {
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import * as Y from 'yjs';
import { navigate, routePath } from '../router';
import { describeError, useStore } from '../storeContext';
import { Button, ClientChip, Icon, Segmented, cx } from '../ui';
import { buildTimeline, positionAt, type Timeline, type TimelineOp } from './derive';
import { describeOp, formatAxis, formatTime, originTexts } from './format';
import type { History, HistoryClient } from './history';
import { replayTree } from './render';
import { ReplayDocument } from './ReplayDocument';
import { Replayer } from './replay';

const SPEEDS = [
  { value: '1', label: '1×', name: 'Normal speed' },
  { value: '4', label: '4×', name: 'Four times as fast' },
  { value: '16', label: '16×', name: 'Sixteen times as fast' },
] as const;
type Speed = (typeof SPEEDS)[number]['value'];

const STEPS = [
  { value: 'op', label: 'op', name: 'Step by operation' },
  { value: 'sync', label: 'sync', name: 'Step by sync' },
] as const;
type StepBy = (typeof STEPS)[number]['value'];

/** Axis labels: start, end and four between. */
const AXIS_STOPS = [0, 0.2, 0.4, 0.6, 0.8, 1];

interface Head {
  /** Operations applied. */
  readonly position: number;
  /** Milliseconds since the recording started. */
  readonly time: number;
}

/** Heading of the starting content, as the document's title. */
function titleOf(history: History): string {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, history.base);
    for (const node of doc.getXmlFragment(CONTENT_FIELD).toArray()) {
      if (node instanceof Y.XmlElement && node.nodeName === 'heading') {
        const text = node
          .toArray()
          .map((child) => (child instanceof Y.XmlText ? child.toString() : ''))
          .join('')
          .replace(/<[^>]*>/g, '')
          .trim();
        if (text) return text;
      }
    }
  } finally {
    doc.destroy();
  }
  return history.room || 'Recording';
}

/** `62 ms`, or `19.9 s` from a second on. */
const formatDelay = (ms: number) =>
  ms < 1000 ? `${Math.max(0, Math.round(ms))} ms` : `${(ms / 1000).toFixed(1)} s`;

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** `left` of an element placed at `fraction` of the lane tracks, inside `.sc-lanes`. */
const laneLeft = (fraction: number) =>
  `calc(var(--space-4) + var(--lane-label) + (100% - 2 * var(--space-4) - var(--lane-label)) * ${fraction.toFixed(5)})`;

export function TimelineView({ history }: { readonly history: History }) {
  const timeline = useMemo(() => buildTimeline(history), [history]);
  const replayer = useMemo(() => new Replayer(timeline), [timeline]);
  useEffect(() => () => replayer.destroy(), [replayer]);
  const total = timeline.ops.length;
  const title = useMemo(() => titleOf(history), [history]);

  const clients = useMemo(() => {
    const byId = new Map<number, HistoryClient>();
    for (const client of history.clients) byId.set(client.clientId, client);
    return byId;
  }, [history]);
  const letterOf = useCallback(
    (client: number) => clients.get(client)?.letter ?? String(client),
    [clients],
  );
  const nameOf = useCallback(
    (client: number) => clients.get(client)?.name ?? `Client ${client}`,
    [clients],
  );
  const colourOf = useCallback(
    (client: number) => {
      const slot = clients.get(client)?.slot;
      return slot ? `ml-c-${slot}` : undefined;
    },
    [clients],
  );

  const [head, setHead] = useState<Head>({ position: total, time: timeline.duration });
  const timeRef = useRef(head.time);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<Speed>('1');
  const [stepBy, setStepBy] = useState<StepBy>('op');
  const [tint, setTint] = useState(true);
  const [showDeleted, setShowDeleted] = useState(true);

  /** Moves the playhead to a time; the position follows. */
  const seek = useCallback(
    (time: number) => {
      const clamped = Math.min(Math.max(0, time), timeline.duration);
      timeRef.current = clamped;
      setHead({ time: clamped, position: positionAt(timeline.ops, clamped) });
    },
    [timeline],
  );

  /** Moves the playhead to a position; the time is when that operation started. */
  const goTo = useCallback(
    (position: number) => {
      const clamped = Math.min(Math.max(0, position), timeline.ops.length);
      // The end of the recording is the last position; every other one sits on its op's tick.
      const time =
        clamped === 0
          ? 0
          : clamped === timeline.ops.length
            ? timeline.duration
            : (timeline.ops[clamped - 1] as TimelineOp).at;
      timeRef.current = time;
      setHead({ time, position: clamped });
    },
    [timeline],
  );

  const step = useCallback(
    (direction: 1 | -1, count = 1) => {
      setPlaying(false);
      if (stepBy === 'op' || count > 1) {
        goTo(head.position + direction * count);
        return;
      }
      const now = timeRef.current;
      if (direction > 0) {
        const next = timeline.syncs.find((sync) => sync.at > now + 0.5);
        seek(next ? next.at : timeline.duration);
      } else {
        const previous = [...timeline.syncs].reverse().find((sync) => sync.at < now - 0.5);
        seek(previous ? previous.at : 0);
      }
    },
    [goTo, head.position, seek, stepBy, timeline],
  );

  const togglePlay = useCallback(() => {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (timeRef.current >= timeline.duration) seek(0);
    setPlaying(true);
  }, [playing, seek, timeline.duration]);

  // Playback follows the clock directly, at the chosen speed; no easing.
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const elapsed = (now - last) * Number(speed);
      last = now;
      const time = Math.min(timeline.duration, timeRef.current + elapsed);
      seek(time);
      if (time >= timeline.duration) setPlaying(false);
      else frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, seek, speed, timeline.duration]);

  const { position, time } = head;
  const nodes = useMemo(
    () => replayTree(replayer.docAt(position), { replayer, position, showDeleted }),
    [replayer, position, showDeleted],
  );

  const current = position > 0 ? timeline.ops[position - 1] : undefined;
  const description = current
    ? describeOp(current, replayer.summaries[position - 1], letterOf)
    : undefined;
  const flag =
    current && description && description.verb !== 'deleted'
      ? { client: current.client, label: `${nameOf(current.client)} · op ${position}` }
      : undefined;

  const counts = new Map<number, number>();
  for (let index = 0; index < position; index++) {
    const op = timeline.ops[index] as TimelineOp;
    counts.set(op.client, (counts.get(op.client) ?? 0) + 1);
  }

  const valueText = `${formatTime(time)}, op ${position} of ${total}${
    current && description ? `: ${nameOf(current.client)} ${description.verb}` : ''
  }`;

  // The flag starts at the end of the inserted text; near the right edge it ends there instead.
  const page = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const article = page.current;
    const caret = article?.querySelector<HTMLElement>('.tl-flag');
    const label = caret?.querySelector<HTMLElement>('.ml-caret__flag');
    if (!article || !caret || !label) return;
    caret.removeAttribute('data-flip');
    const limit = (article.parentElement ?? article).getBoundingClientRect().right;
    if (label.getBoundingClientRect().right > limit - 8) caret.setAttribute('data-flip', '');
  }, [nodes, flag?.label]);

  const tracks = useRef<HTMLDivElement>(null);
  const timeAtPointer = (clientX: number) => {
    const track = tracks.current?.querySelector('.sc-lane__track');
    if (!track) return timeRef.current;
    const box = track.getBoundingClientRect();
    const fraction = box.width > 0 ? (clientX - box.left) / box.width : 0;
    return Math.min(Math.max(fraction, 0), 1) * timeline.duration;
  };
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    setPlaying(false);
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.focus();
    seek(timeAtPointer(event.clientX));
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    seek(timeAtPointer(event.clientX));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowUp':
        step(1);
        break;
      case 'ArrowLeft':
      case 'ArrowDown':
        step(-1);
        break;
      case 'PageUp':
        step(1, 10);
        break;
      case 'PageDown':
        step(-1, 10);
        break;
      case 'Home':
        setPlaying(false);
        goTo(0);
        break;
      case 'End':
        setPlaying(false);
        goTo(total);
        break;
      case ' ':
        togglePlay();
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  const fraction = time / timeline.duration;

  return (
    <div className="tl">
      <div className="sc-body tl-body">
        <main className="sc-main tl-main" aria-labelledby="tl-title">
          <div className="sc-doctools">
            <div className="sc-crumb">
              <h1 className="tl-crumb">Timeline</h1>
              <Icon name="chevronRight" size="sm" />
              <b id="tl-title">{title}</b>
            </div>
            <span className="sc-spacer" />
            <span className="ml-faint tl-readonly">Read-only replay</span>
            <SaveVersion replayer={replayer} position={position} title={title} />
          </div>
          <div className="sc-editor tl-editor">
            <article ref={page} className="sc-page ml-doc tl-doc" aria-label="Replayed document">
              <ReplayDocument
                nodes={nodes}
                colourOf={colourOf}
                nameOf={nameOf}
                tint={tint}
                flag={flag}
              />
            </article>
          </div>
        </main>
        <aside className="sc-side sc-side--right tl-side" aria-label="Replay details">
          <OpCard
            current={current}
            position={position}
            time={time}
            description={description}
            history={history}
            nameOf={nameOf}
            letterOf={letterOf}
            colourSlot={current ? clients.get(current.client)?.slot : undefined}
          />
          <div className="sc-card__label tl-side__label">
            {position === 0 ? 'Authors before the first op' : `Authors up to op ${position}`}
          </div>
          <div className="sc-legend">
            {history.clients.map((client) => (
              <div key={client.clientId} className={cx('sc-legend__row', `ml-c-${client.slot}`)}>
                <ClientChip slot={client.slot} letter={client.letter} />
                <span>{client.name}</span>
                <span className="ml-mono">{plural(counts.get(client.clientId) ?? 0, 'op')}</span>
              </div>
            ))}
          </div>
          <label className="tl-check">
            <input type="checkbox" checked={tint} onChange={(e) => setTint(e.target.checked)} />
            Tint text by author
          </label>
          <label className="tl-check">
            <input
              type="checkbox"
              checked={showDeleted}
              onChange={(e) => setShowDeleted(e.target.checked)}
            />
            Show deleted text
          </label>
          <p className="sc-anno tl-anno">
            <Icon name="timeline" size="sm" />
            <span>{explain(timeline, nameOf, clients)}</span>
          </p>
        </aside>
      </div>
      <section className="sc-scrub" aria-label="Timeline scrubber">
        <div className="sc-scrub__bar">
          <Button iconOnly icon="stepBack" aria-label="Step back" onClick={() => step(-1)} />
          <Button
            iconOnly
            variant="primary"
            className="tl-play"
            icon={playing ? 'pause' : 'play'}
            aria-label={playing ? 'Pause' : 'Play'}
            onClick={togglePlay}
          />
          <Button iconOnly icon="stepForward" aria-label="Step forward" onClick={() => step(1)} />
          <span className="sc-scrub__time tl-clock" aria-hidden="true">
            {formatTime(time)} <span>/ {formatTime(timeline.duration)}</span>
          </span>
          <span className="sc-sep" />
          <span className="sc-scrub__time tl-count" aria-hidden="true">
            op {position} <span>/ {total}</span>
          </span>
          <span className="sc-spacer" />
          <span className="ml-field__label" aria-hidden="true">
            Speed
          </span>
          <Segmented label="Speed" options={SPEEDS} value={speed} onChange={setSpeed} />
          <span className="ml-field__label tl-stepby" aria-hidden="true">
            Step by
          </span>
          <Segmented label="Step by" options={STEPS} value={stepBy} onChange={setStepBy} />
        </div>
        <div
          ref={tracks}
          className="sc-lanes tl-lanes"
          role="slider"
          tabIndex={0}
          aria-label="Playhead"
          aria-orientation="horizontal"
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={position}
          aria-valuetext={valueText}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onKeyDown={onKeyDown}
        >
          <Lanes timeline={timeline} fraction={fraction} />
          <div className="sc-axis" aria-hidden="true">
            {AXIS_STOPS.map((stop) => (
              <span
                key={stop}
                className={cx(stop !== 0 && stop !== 0.4 && stop !== 1 && 'sc-axis__minor')}
                style={
                  stop === 1
                    ? { left: '100%', transform: 'translateX(-100%)' }
                    : { left: `${stop * 100}%` }
                }
              >
                {formatAxis(stop * timeline.duration, timeline.duration)}
              </span>
            ))}
          </div>
          {timeline.syncs.map((sync) => (
            <span
              key={sync.at}
              className="sc-syncline"
              style={{ left: laneLeft(sync.at / timeline.duration) }}
              aria-hidden="true"
            />
          ))}
          <span className="sc-playhead" style={{ left: laneLeft(fraction) }} aria-hidden="true" />
        </div>
      </section>
    </div>
  );
}

/**
 * One lane per client: offline spans hatched, a tick per operation. The ticks are drawn twice,
 * faint and full, and the full layer is clipped at the playhead, so moving the playhead changes
 * one style instead of every tick.
 */
function Lanes({ timeline, fraction }: { readonly timeline: Timeline; readonly fraction: number }) {
  const lanes = useMemo(
    () =>
      timeline.history.clients.map((client) => {
        const ticks = timeline.ops
          .filter((op) => op.client === client.clientId)
          .map((op) => (
            <span
              key={op.index}
              className="sc-tick"
              style={{ left: `${((op.at / timeline.duration) * 100).toFixed(3)}%` }}
            />
          ));
        const spans = timeline.spans
          .filter((span) => span.slot === client.slot)
          .map((span) => (
            <span
              key={span.from}
              className="sc-off"
              style={{
                left: `${((span.from / timeline.duration) * 100).toFixed(3)}%`,
                width: `${(((span.to - span.from) / timeline.duration) * 100).toFixed(3)}%`,
              }}
            />
          ));
        return { client, ticks, spans };
      }),
    [timeline],
  );
  const clip = { clipPath: `inset(0 calc(${((1 - fraction) * 100).toFixed(3)}% - 2px) 0 0)` };
  return (
    <>
      {lanes.map(({ client, ticks, spans }) => (
        <div key={client.clientId} className={cx('sc-lane', `ml-c-${client.slot}`)}>
          <span className="sc-lane__who">
            <ClientChip slot={client.slot} letter={client.letter} />
            {client.name}
          </span>
          <div className="sc-lane__track">
            {spans}
            <span className="tl-ticks tl-ticks--future">{ticks}</span>
            <span className="tl-ticks" style={clip}>
              {ticks}
            </span>
          </div>
        </div>
      ))}
    </>
  );
}

function OpCard({
  current,
  position,
  time,
  description,
  history,
  nameOf,
  letterOf,
  colourSlot,
}: {
  readonly current: TimelineOp | undefined;
  readonly position: number;
  readonly time: number;
  readonly description: ReturnType<typeof describeOp> | undefined;
  readonly history: History;
  readonly nameOf: (client: number) => string;
  readonly letterOf: (client: number) => string;
  readonly colourSlot: HistoryClient['slot'] | undefined;
}) {
  if (!current || !description) {
    return (
      <div className="sc-card tl-card" aria-live="polite">
        <span className="sc-card__label">At {formatTime(time)} · before any op</span>
        <div className="tl-card__title">Starting content</div>
        <p className="tl-card__meta">
          What every client began with in “{history.title}”. Step forward to replay the edits.
        </p>
      </div>
    );
  }
  const reached =
    current.reachedAt === undefined
      ? 'Never reached the relay.'
      : current.offline
        ? `Made offline; reached the others at ${formatTime(current.reachedAt)}.`
        : `Reached the relay after ${formatDelay(current.reachedAt - current.end)}.`;
  return (
    <div className="sc-card tl-card" aria-live="polite">
      <span className="sc-card__label">
        At {formatTime(current.at)} · op {position}
      </span>
      <div className="tl-card__title">
        {colourSlot && <ClientChip slot={colourSlot} letter={letterOf(current.client)} />}
        {nameOf(current.client)} {description.verb}
      </div>
      {(description.range || description.content) && (
        <div className="ml-mono tl-card__what">
          {description.range}
          {description.range && description.content ? ' ' : ''}
          {description.content && <span className="tl-card__content">{description.content}</span>}
        </div>
      )}
      {description.origins && (
        <div className="ml-origins">
          {originTexts(description.origins, letterOf).map((text) => (
            <span key={text}>{text}</span>
          ))}
        </div>
      )}
      <p className="tl-card__meta">{reached}</p>
    </div>
  );
}

/** The note under the legend: what the hatches and the dashed lines mean in this run. */
function explain(
  timeline: Timeline,
  nameOf: (client: number) => string,
  clients: ReadonlyMap<number, HistoryClient>,
): string {
  const { spans, syncs } = timeline;
  if (spans.length === 0) {
    return 'No client went offline in this run: every edit went to the relay as it was made.';
  }
  const who = (slot: string) => {
    const client = [...clients.values()].find((candidate) => candidate.slot === slot);
    return client ? nameOf(client.clientId) : `Client ${slot.toUpperCase()}`;
  };
  const shown = spans.slice(0, 3).map((span, index) => {
    const until = span.open ? 'the end' : formatTime(span.to);
    const from = `from ${formatTime(span.from)} to ${until}`;
    return index === 0 ? `${who(span.slot)} was offline ${from}` : `${who(span.slot)} ${from}`;
  });
  const rest = spans.length > 3 ? `, and ${plural(spans.length - 3, 'more span')}` : '';
  const edited = timeline.ops.some((op) => op.offline);
  const offline = `${spans.length === 1 ? 'Hatched span' : 'Hatched spans'}: ${shown.join(', ')}${rest}${
    edited ? ', editing all the same' : ''
  }.`;
  const lines =
    syncs.length === 0
      ? ''
      : syncs.length === 1
        ? ' The dashed line marks the sync that delivered those edits to the others.'
        : ' The dashed lines mark the syncs that delivered those edits to the others.';
  return offline + lines;
}

/** Saves the replayed state as a new document of this browser. */
function SaveVersion({
  replayer,
  position,
  title,
}: {
  readonly replayer: Replayer;
  readonly position: number;
  readonly title: string;
}) {
  const store = useStore();
  const [state, setState] = useState<{ saving: boolean; error: string | null }>({
    saving: false,
    error: null,
  });
  const save = async () => {
    setState({ saving: true, error: null });
    // Copy the visible content: new items by this browser, nothing of the lab's history.
    const source = replayer.docAt(position).getXmlFragment(CONTENT_FIELD);
    const nodes = source
      .toArray()
      .filter((node) => node instanceof Y.XmlElement || node instanceof Y.XmlText)
      .map((node) => node.clone());
    try {
      const meta = await store.create(title);
      const target = new YjsDocument(meta.id);
      await target.whenLoaded;
      target.ydoc.transact(() => {
        target.ydoc.getXmlFragment(CONTENT_FIELD).insert(0, nodes);
      });
      await target.flush();
      await target.destroy();
      navigate(routePath({ name: 'editor', id: meta.id }));
    } catch (error) {
      setState({ saving: false, error: describeError(error) });
    }
  };
  return (
    <>
      {state.error && (
        <span className="tl-error" role="alert">
          {state.error}
        </span>
      )}
      <Button disabled={state.saving} onClick={() => void save()}>
        {state.saving ? 'Saving…' : 'Save as document'}
      </Button>
    </>
  );
}
