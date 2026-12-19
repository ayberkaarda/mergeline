import { DocumentEditor, MemoryDocument, type PresenceUser } from '@mergeline/editor';
import { useId, useMemo, useState } from 'react';
import { ClientPaneHeader, cx, createCaretElement, Icon, type NetworkConditions } from '../ui';
import { useNow } from './hooks';
import type { NetworkSettings, Slot } from './scenarios';
import type { LabSession, ReplicaSnapshot } from './session';

export interface ClientPaneProps {
  readonly session: LabSession;
  readonly snapshot: ReplicaSnapshot;
  /** Three or four clients: the ranges hide behind a "Network" control. */
  readonly compact: boolean;
}

/** Only the fields that were given: one slider moved, the others keep their current value. */
function definedFields(change: Partial<NetworkConditions>): Partial<NetworkSettings> {
  const fields: { -readonly [K in keyof NetworkSettings]?: number } = {};
  if (change.latencyMs !== undefined) fields.latencyMs = change.latencyMs;
  if (change.jitterMs !== undefined) fields.jitterMs = change.jitterMs;
  if (change.dropPercent !== undefined) fields.dropPercent = change.dropPercent;
  return fields;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

function isSlot(value: unknown): value is Slot {
  return value === 'a' || value === 'b' || value === 'c' || value === 'd';
}

/** One simulated client: its identity and network, its own editor and its sync state. */
export function ClientPane({ session, snapshot, compact }: ClientPaneProps) {
  const { replica, cable, network, pending, reconnectAt, vector, stats, status } = snapshot;
  const [networkOpen, setNetworkOpen] = useState(false);
  const networkId = useId();
  const now = useNow(cable === 'reconnecting' && reconnectAt !== undefined);

  const document = useMemo(
    () =>
      new MemoryDocument(`lab-${replica.slot}`, replica.doc, {
        presence: {
          awareness: replica.provider.awareness,
          cursor: (user: PresenceUser) =>
            createCaretElement({
              slot: isSlot(user.slot) ? user.slot : 'a',
              name: user.name,
            }),
          selection: (user: PresenceUser) => ({
            class: `ml-sel ml-c-${isSlot(user.slot) ? user.slot : 'a'}`,
          }),
        },
        attribution: {
          since: () => session.baseline,
          classFor: (client) => {
            const slot = session.slotOf(client);
            return slot ? `ml-run ml-c-${slot}` : undefined;
          },
        },
      }),
    [replica, session],
  );

  const cableMeta =
    cable === 'online'
      ? `${network.latencyMs} ms`
      : cable === 'offline'
        ? pending > 0
          ? `${pending} queued`
          : undefined
        : reconnectAt !== undefined
          ? `retry ${(Math.max(0, reconnectAt - now) / 1000).toFixed(1)} s`
          : 'handshake';

  const conditions: NetworkConditions = {
    latencyMs: network.latencyMs,
    jitterMs: network.jitterMs,
    dropPercent: network.dropPercent,
  };

  const queueText =
    pending > 0
      ? `${plural(pending, 'update')} queued`
      : cable === 'offline'
        ? 'offline'
        : status === 'synced'
          ? 'synced'
          : 'syncing';

  return (
    <section
      className={cx('ml-pane lab-pane', cable === 'offline' && 'ml-pane--offline')}
      aria-label={replica.name}
      data-slot={replica.slot}
    >
      <ClientPaneHeader
        slot={replica.slot}
        name={replica.name}
        clientId={replica.clientId}
        cable={cable}
        cableMeta={cableMeta}
        plugged={cable !== 'offline'}
        onCableChange={(connected) => session.setConnected(replica.slot, connected)}
        network={conditions}
        onNetworkChange={(change) => session.setNetwork(replica.slot, definedFields(change))}
        compact={compact}
        networkOpen={networkOpen}
        networkId={networkId}
        extra={
          compact ? (
            <button
              type="button"
              className="lab-netbtn"
              aria-expanded={networkOpen}
              aria-controls={networkId}
              aria-label={`${replica.name} network: ${network.latencyMs} ms latency, ${network.dropPercent} % drop`}
              onClick={() => setNetworkOpen((open) => !open)}
            >
              {network.latencyMs} ms · {network.dropPercent} % drop
              <Icon name="chevronDown" size="sm" />
            </button>
          ) : undefined
        }
      />
      <div className="ml-pane__body lab-pane__body">
        <DocumentEditor document={document} toolbar={false} label={`${replica.name} document`} />
      </div>
      <footer className="ml-pane__foot lab-pane__foot">
        <span className="lab-pane__sv" title="State vector: operations seen from each client">
          SV {'{'}
          {vector.map((entry, index) => (
            <span key={entry.label}>
              {index > 0 && ' · '}
              {entry.label}:{entry.clock}
            </span>
          ))}
          {'}'}
        </span>
        <span className="ml-pane__spacer" />
        <span className="lab-pane__stats" title="Frames sent, received and lost on this link">
          ↑{stats.framesUp} ↓{stats.framesDown}
          {stats.dropped > 0 && ` · ${stats.dropped} lost`}
        </span>
        <span className={cx('lab-pane__queue', pending > 0 && 'lab-pane__queue--wait')}>
          {queueText}
        </span>
      </footer>
    </section>
  );
}
