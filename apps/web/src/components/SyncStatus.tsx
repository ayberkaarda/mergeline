import { StatusPill, type StatusTone } from '../ui';

/** Connection to the relay as the editor header shows it. */
export type SyncState = 'local' | 'connecting' | 'synced' | 'offline';

const PILL: Record<SyncState, { tone: StatusTone; label: string; hint: string }> = {
  local: { tone: 'idle', label: 'Local', hint: 'Stored in this browser only; not shared' },
  connecting: { tone: 'wait', label: 'Connecting…', hint: 'Reaching the relay' },
  synced: { tone: 'ok', label: 'Synced', hint: 'Every change has reached the relay' },
  offline: { tone: 'fail', label: 'Offline', hint: 'Changes are kept here and sync later' },
};

export interface SyncStatusProps {
  readonly state?: SyncState | undefined;
  /** Updates waiting for the relay; shown as a second pill when above zero. */
  readonly queued?: number | undefined;
}

/** Sync status pills for the editor header. Without props it reports a local-only document. */
export function SyncStatus({ state = 'local', queued = 0 }: SyncStatusProps) {
  const pill = PILL[state];
  return (
    <span className="sync-status" role="status" aria-live="polite">
      <StatusPill tone={pill.tone} title={pill.hint}>
        {pill.label}
      </StatusPill>
      {queued > 0 && (
        <StatusPill tone="wait">
          {queued} {queued === 1 ? 'update' : 'updates'} queued
        </StatusPill>
      )}
    </span>
  );
}
