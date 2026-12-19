import type { SaveState } from '@mergeline/editor';
import { Button } from '../ui';

const LABELS: Record<SaveState, string> = {
  loading: 'Loading…',
  saving: 'Saving…',
  saved: 'Saved',
  error: 'Not saved',
};

const HINTS: Record<SaveState, string> = {
  loading: 'Reading the document from this device',
  saving: 'Writing changes to this device',
  saved: 'All changes are stored on this device',
  error: 'Writing to local storage failed; keep this tab open and retry',
};

/** Shows whether local edits have reached IndexedDB, with a retry after failures. */
export function SaveIndicator({
  state,
  onRetry,
}: {
  readonly state: SaveState;
  readonly onRetry?: (() => void) | undefined;
}) {
  return (
    <span className="save-indicator-group">
      <span
        className={`save-indicator save-indicator--${state}`}
        role="status"
        aria-live="polite"
        title={HINTS[state]}
        data-state={state}
      >
        {LABELS[state]}
      </span>
      {state === 'saved' && <span className="save-indicator__where">in this browser</span>}
      {state === 'error' && onRetry && (
        <Button variant="ghost" size="sm" onClick={onRetry}>
          Retry save
        </Button>
      )}
    </span>
  );
}
