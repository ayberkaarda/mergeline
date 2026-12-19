import { useLayoutEffect, useRef } from 'react';
import { ClientChip, cx, Icon, StatusPill } from '../ui';
import { useReducedMotion } from './hooks';
import type { Slot } from './scenarios';
import type { Packet } from './packets';
import type { CableState } from './session';

/** What the relay lane reads about a client, on either engine. */
interface ReplicaSnapshot {
  readonly replica: { readonly slot: Slot; readonly name: string; readonly letter: string };
  readonly cable: CableState;
  readonly pending: number;
}

/** What the relay lane reads about the lab, on either engine. */
interface LabSnapshot {
  readonly room: string;
  readonly replicas: readonly ReplicaSnapshot[];
  readonly packets: readonly Packet[];
  readonly logSize: number;
}

/** Frames shorter than this are not drawn travelling: there is nothing to see. */
const MIN_VISIBLE_TRAVEL_MS = 40;
/** Entries listed in the relay lane. */
const LIST_LIMIT = 8;

const letter = (slot: Slot) => slot.toUpperCase();

/**
 * A frame travelling along one half of the wire. It moves at the simulated latency: the
 * animation runs from the frame's send time to its arrival, so a late render starts midway.
 */
function PacketDot({ packet, towardRight }: { packet: Packet; towardRight: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const duration = Math.max(1, packet.arriveAt - packet.sentAt);
    const from = towardRight ? 'translateX(0%)' : 'translateX(100%)';
    const to = towardRight ? 'translateX(100%)' : 'translateX(0%)';
    const animation = element.animate([{ transform: from }, { transform: to }], {
      duration,
      delay: Math.min(0, packet.sentAt - Date.now()),
      easing: 'linear',
      fill: 'both',
    });
    return () => animation.cancel();
  }, [packet.arriveAt, packet.sentAt, towardRight]);
  return (
    <span className="lab-wire__track" ref={ref} aria-hidden="true">
      <span
        className={cx(
          'lab-wire__dot',
          `ml-c-${packet.slot}`,
          !packet.carriesUpdate && 'lab-wire__dot--control',
        )}
      />
    </span>
  );
}

function Segment({
  cable,
  packets,
  clientOnLeft,
}: {
  cable: CableState;
  packets: readonly Packet[];
  clientOnLeft: boolean;
}) {
  return (
    <span
      className={cx(
        'sc-wire__seg lab-wire__seg',
        cable === 'offline' && 'sc-wire__seg--cut',
        cable === 'reconnecting' && 'lab-wire__seg--wait',
      )}
    >
      {packets.map((packet) => (
        <PacketDot
          key={packet.key}
          packet={packet}
          // Up travels from the client to the relay; the relay sits between the halves.
          towardRight={(packet.direction === 'up') === clientOnLeft}
        />
      ))}
    </span>
  );
}

function travelling(packets: readonly Packet[], slot: Slot): Packet[] {
  return packets.filter(
    (packet) =>
      packet.slot === slot &&
      packet.outcome === undefined &&
      packet.arriveAt - packet.sentAt >= MIN_VISIBLE_TRAVEL_MS,
  );
}

/** Wire diagram A — relay — B with the frames on it. */
function Wire({
  left,
  right,
  packets,
}: {
  left: ReplicaSnapshot;
  right: ReplicaSnapshot;
  packets: readonly Packet[];
}) {
  const reduced = useReducedMotion();
  const show = (slot: Slot) => (reduced ? [] : travelling(packets, slot));
  return (
    <div className="sc-wire lab-wire" role="img" aria-label={wireLabel(left, right)}>
      <ClientChip slot={left.replica.slot} size="sm" />
      <Segment cable={left.cable} packets={show(left.replica.slot)} clientOnLeft />
      <span className="sc-wire__node">
        <Icon name="relay" size="sm" />
      </span>
      <Segment cable={right.cable} packets={show(right.replica.slot)} clientOnLeft={false} />
      <ClientChip slot={right.replica.slot} size="sm" />
    </div>
  );
}

const CABLE_WORD: Record<CableState, string> = {
  online: 'connected',
  offline: 'cut',
  reconnecting: 'reconnecting',
};

function wireLabel(left: ReplicaSnapshot, right: ReplicaSnapshot): string {
  return `${left.replica.name} ${CABLE_WORD[left.cable]}, ${right.replica.name} ${CABLE_WORD[right.cable]}`;
}

interface Entry {
  readonly key: string;
  readonly title: string;
  readonly bytes: number | undefined;
  readonly from: Slot | 'relay';
  readonly to: Slot | 'relay';
  readonly state: string;
  readonly tone: 'quiet' | 'wait' | 'fail';
  /** Messages folded into this entry (consecutive ones of the same kind and outcome). */
  readonly count: number;
  /** Mono detail after the title instead of a size, e.g. `14 updates`. */
  readonly detail?: string;
}

/** What two entries must share to be folded into one. */
const foldKey = (entry: Entry) =>
  `${entry.title}|${entry.from}|${entry.to}|${entry.tone}|${entry.state.split(' ')[0]}`;

/** Folds runs of the same message (a burst of keystrokes) into one entry with a count. */
function fold(entries: readonly Entry[]): Entry[] {
  const folded: Entry[] = [];
  for (const entry of entries) {
    const last = folded.at(-1);
    if (last && last.tone !== 'wait' && foldKey(last) === foldKey(entry)) {
      folded[folded.length - 1] = {
        ...last,
        count: last.count + entry.count,
        bytes: (last.bytes ?? 0) + (entry.bytes ?? 0),
      };
    } else {
      folded.push(entry);
    }
  }
  return folded;
}

function packetEntry(packet: Packet): Entry {
  const who = letter(packet.slot);
  const up = packet.direction === 'up';
  const travel = Math.round(packet.arriveAt - packet.sentAt);
  const base = {
    key: packet.key,
    count: 1,
    bytes: packet.bytes,
    from: up ? packet.slot : ('relay' as const),
    to: up ? ('relay' as const) : packet.slot,
  };
  if (packet.outcome === 'cut')
    return { ...base, title: titleOf(packet), state: 'lost in cut', tone: 'fail' };
  if (packet.outcome === undefined) {
    return { ...base, title: titleOf(packet), state: 'in flight', tone: 'quiet' };
  }
  if (up && packet.kind === 'Update') {
    return {
      ...base,
      title: 'Update',
      state: packet.ackedAfterMs === undefined ? 'stored' : `acked +${packet.ackedAfterMs} ms`,
      tone: 'quiet',
    };
  }
  return {
    ...base,
    title: titleOf(packet),
    state: up ? `+${travel} ms` : `applied +${travel} ms`,
    tone: 'quiet',
  };
  function titleOf(p: Packet): string {
    if (p.kind === 'Hello') return 'Hello · SV';
    if (p.kind === 'Diff') return `Diff for ${who}`;
    if (p.kind === 'Update' && !up) return `Update to ${who}`;
    return p.kind;
  }
}

function heldEntries(replicas: readonly ReplicaSnapshot[]): Entry[] {
  return replicas
    .filter((replica) => replica.cable === 'offline' && replica.pending > 0)
    .map((replica) => ({
      key: `held-${replica.replica.slot}`,
      title: 'Queued',
      count: 1,
      detail: `${replica.pending} ${replica.pending === 1 ? 'update' : 'updates'}`,
      bytes: undefined,
      from: replica.replica.slot,
      to: 'relay',
      state: `held · ${replica.replica.letter} offline`,
      tone: 'wait',
    }));
}

function Endpoint({ end }: { end: Slot | 'relay' }) {
  return end === 'relay' ? <Icon name="relay" size="sm" /> : <ClientChip slot={end} size="sm" />;
}

function MessageList({ snapshot }: { snapshot: LabSnapshot }) {
  const listed = snapshot.packets.filter((packet) => packet.notable);
  const entries = [
    ...heldEntries(snapshot.replicas),
    ...fold(
      listed
        .slice(-LIST_LIMIT * 6)
        .reverse()
        .map(packetEntry),
    ),
  ].slice(0, LIST_LIMIT);
  return (
    <ol className="sc-relay__list lab-relay__list" aria-label="Recent messages">
      {entries.length === 0 && <li className="lab-relay__empty">No messages yet</li>}
      {entries.map((entry) => (
        <li key={entry.key} className={cx('sc-packet', entry.tone === 'wait' && 'sc-packet--held')}>
          <span className="sc-packet__kind">
            {entry.title}
            {entry.count > 1 && <span className="lab-packet__count"> ×{entry.count}</span>}
            {entry.detail !== undefined ? (
              <span className="lab-packet__bytes"> {entry.detail}</span>
            ) : (
              entry.bytes !== undefined && (
                <span className="lab-packet__bytes"> {entry.bytes} B</span>
              )
            )}
          </span>
          <span className="sc-packet__route">
            <Endpoint end={entry.from} />
            <span aria-label="to">→</span>
            <Endpoint end={entry.to} />
          </span>
          {entry.tone === 'wait' ? (
            <StatusPill tone="wait" plain>
              {entry.state}
            </StatusPill>
          ) : (
            <span className={cx('sc-packet__ok', entry.tone === 'fail' && 'lab-packet__fail')}>
              {entry.state}
            </span>
          )}
        </li>
      ))}
    </ol>
  );
}

const connectedCount = (replicas: readonly ReplicaSnapshot[]) =>
  replicas.filter((replica) => replica.cable === 'online').length;

/** Relay column between two clients: wire diagram, recent messages, log size. */
export function RelayLane({ snapshot }: { snapshot: LabSnapshot }) {
  const [left, right] = snapshot.replicas;
  if (!left || !right) return null;
  return (
    <aside className="sc-relay lab-relay" aria-label="Relay">
      <div className="sc-relay__head">
        <span className="sc-relay__title">
          <Icon name="relay" />
          Relay
        </span>
        <span className="lab-relay__room">room {snapshot.room}</span>
        <Wire left={left} right={right} packets={snapshot.packets} />
      </div>
      <MessageList snapshot={snapshot} />
      <div className="sc-relay__foot">
        log {snapshot.logSize} {snapshot.logSize === 1 ? 'update' : 'updates'} ·{' '}
        {connectedCount(snapshot.replicas)} connected
      </div>
    </aside>
  );
}

/** One-line relay summary above three or four clients. */
export function RelayStrip({ snapshot }: { snapshot: LabSnapshot }) {
  const count = (state: CableState) =>
    snapshot.replicas.filter((replica) => replica.cable === state).length;
  const inFlight = snapshot.packets.filter(
    (packet) => packet.outcome === undefined && packet.carriesUpdate,
  ).length;
  return (
    <div className="sc-strip lab-strip" role="group" aria-label="Relay">
      <Icon name="relay" size="sm" />
      <b className="lab-strip__title">Relay</b>
      <span className="ml-mono">room {snapshot.room}</span>
      <span className="sc-sep" />
      <span>{count('online')} connected</span>
      <span className="sc-sep" />
      <span>{count('reconnecting')} reconnecting</span>
      <span className="sc-sep" />
      <span>{count('offline')} offline</span>
      <span className="sc-sep" />
      <span className="ml-mono">
        log {snapshot.logSize} {snapshot.logSize === 1 ? 'update' : 'updates'}
        {inFlight > 0 && ` · ${inFlight} on the wire`}
      </span>
    </div>
  );
}
