import type { SaveState } from '@mergeline/editor';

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
  error: 'Writing to local storage failed; keep this tab open and try again',
};

/** Shows whether local edits have reached IndexedDB. */
export function SaveIndicator({ state }: { readonly state: SaveState }) {
  return (
    <span
      className={`save-indicator save-indicator--${state}`}
      role="status"
      aria-live="polite"
      title={HINTS[state]}
      data-state={state}
    >
      {LABELS[state]}
    </span>
  );
}
