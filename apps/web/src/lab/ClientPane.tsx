import { DocumentEditor, MemoryDocument } from '@mergeline/editor';
import type { LinkStats, SyncStatus } from '@mergeline/sync';
import { type ReactNode, useEffect, useId, useMemo, useState } from 'react';
import { CaretRenderer } from '../presence/carets';
import { ClientPaneHeader, type ClientSlot, cx, Icon, type NetworkConditions } from '../ui';
import { useNow } from './hooks';
import type { NetworkSettings } from './scenarios';
import type { CableState, LabSession, ReplicaSnapshot } from './session';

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

/** One simulated client: its identity and network, its own editor and its sync state. */
export function ClientPane({ session, snapshot, compact }: ClientPaneProps) {
  const { replica } = snapshot;

  // The same carets as the app's editor, in the lab clients' colours and names.
  const carets = useMemo(() => new CaretRenderer(replica.provider.awareness), [replica]);
  useEffect(() => carets.attach(), [carets]);

  const document = useMemo(
    () =>
      new MemoryDocument(`lab-${replica.slot}`, replica.doc, {
        presence: carets.options,
        attribution: {
          since: () => session.baseline,
          classFor: (client) => {
            const slot = session.slotOf(client);
            return slot ? `ml-run ml-c-${slot}` : undefined;
          },
        },
      }),
    [replica, session, carets],
  );

  return (
    <PaneShell
      snapshot={snapshot}
      compact={compact}
      onCableChange={(connected) => session.setConnected(replica.slot, connected)}
      onNetworkChange={(change) => session.setNetwork(replica.slot, change)}
    >
      <DocumentEditor document={document} toolbar={false} label={`${replica.name} document`} />
    </PaneShell>
  );
}

/** What a pane shows about its client, on either engine. */
export interface PaneSnapshot {
  readonly replica: {
    readonly slot: ClientSlot;
    readonly name: string;
    readonly clientId: number;
  };
  readonly cable: CableState;
  readonly status: SyncStatus;
  readonly pending: number;
  readonly reconnectAt: number | undefined;
  readonly network: NetworkSettings;
  readonly vector: readonly { readonly label: string; readonly clock: number }[];
  readonly stats: Readonly<LinkStats>;
}

export interface PaneShellProps {
  readonly snapshot: PaneSnapshot;
  readonly compact: boolean;
  readonly onCableChange: (connected: boolean) => void;
  readonly onNetworkChange: (change: Partial<NetworkSettings>) => void;
  /** The client's document. */
  readonly children: ReactNode;
}

/** A client pane around its document: header with cable and network, footer with sync state. */
export function PaneShell({
  snapshot,
  compact,
  onCableChange,
  onNetworkChange,
  children,
}: PaneShellProps) {
  const { replica, cable, network, pending, reconnectAt, vector, stats, status } = snapshot;
  const [networkOpen, setNetworkOpen] = useState(false);
  const networkId = useId();
  const now = useNow(cable === 'reconnecting' && reconnectAt !== undefined);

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
        onCableChange={onCableChange}
        network={conditions}
        onNetworkChange={(change) => onNetworkChange(definedFields(change))}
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
      <div className="ml-pane__body lab-pane__body">{children}</div>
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
