import type { SyncStatus } from '@mergeline/sync';

const LABELS: Record<SyncStatus, string> = {
  offline: 'Offline',
  connecting: 'Connecting…',
  online: 'Syncing…',
  syncing: 'Syncing…',
  synced: 'Synced',
};

const HINTS: Record<SyncStatus, string> = {
  offline: 'Not connected to the relay; edits are kept on this device and sent later',
  connecting: 'Connecting to the relay',
  online: 'Exchanging changes with the relay',
  syncing: 'Exchanging changes with the relay',
  synced: 'Every change on this device is stored on the relay',
};

/** Shows whether local edits have reached the relay and how many collaborators are online. */
export function SyncIndicator({
  status,
  peers,
}: {
  readonly status: SyncStatus;
  readonly peers: number;
}) {
  return (
    <span className="sync-indicator-group">
      <span
        className={`sync-indicator sync-indicator--${status}`}
        role="status"
        aria-live="polite"
        title={HINTS[status]}
        data-state={status}
      >
        <span className="sync-indicator__dot" aria-hidden="true" />
        {LABELS[status]}
      </span>
      {status !== 'offline' && peers > 0 && (
        <span className="presence-count" data-peers={peers}>
          {peers === 1 ? '1 other online' : `${peers} others online`}
        </span>
      )}
    </span>
  );
}
