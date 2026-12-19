import { StatusPill, type StatusTone } from '../ui';

/** Connection to the relay as the editor header shows it. */
export type SyncState = 'local' | 'connecting' | 'syncing' | 'synced' | 'offline';

const PILL: Record<SyncState, { tone: StatusTone; label: string; hint: string }> = {
  local: { tone: 'idle', label: 'Local', hint: 'Opening the document on this device' },
  connecting: { tone: 'wait', label: 'Connecting…', hint: 'Reaching the relay' },
  syncing: { tone: 'wait', label: 'Syncing…', hint: 'Exchanging changes with the relay' },
  synced: {
    tone: 'ok',
    label: 'Synced',
    hint: 'Every change to this document, title included, has reached the relay',
  },
  offline: {
    tone: 'fail',
    label: 'Offline',
    hint: 'Changes are kept on this device and sync when the relay is reachable',
  },
};

export interface SyncStatusProps {
  readonly state?: SyncState | undefined;
  /** Updates waiting for the relay; shown as a second pill when above zero. */
  readonly queued?: number | undefined;
  /** Other people connected to the same document. */
  readonly peers?: number | undefined;
}

/** Sync status pills for the editor header. */
export function SyncStatus({ state = 'local', queued = 0, peers = 0 }: SyncStatusProps) {
  const pill = PILL[state];
  return (
    <span className="sync-status" role="status" aria-live="polite" data-state={state}>
      <StatusPill tone={pill.tone} title={pill.hint} className="sync-status__state">
        {pill.label}
      </StatusPill>
      {queued > 0 && (
        <StatusPill tone="wait" className="sync-status__queued">
          {queued} {queued === 1 ? 'update' : 'updates'} queued
        </StatusPill>
      )}
      {state !== 'offline' && peers > 0 && (
        <StatusPill tone="idle" className="sync-status__peers">
          {peers === 1 ? '1 other online' : `${peers} others online`}
        </StatusPill>
      )}
    </span>
  );
}
