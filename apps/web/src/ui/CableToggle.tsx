import { cx } from './cx';

export type CableState = 'online' | 'offline' | 'reconnecting';

const WORDS: Record<CableState, string> = {
  online: 'Online',
  offline: 'Offline',
  reconnecting: 'Reconnecting',
};

const SPOKEN: Record<CableState, string> = {
  online: 'connected',
  offline: 'cut',
  reconnecting: 'reconnecting',
};

export interface CableToggleProps {
  readonly state: CableState;
  /** Mono detail after the word: RTT when online, queued count offline, backoff reconnecting. */
  readonly meta?: string | undefined;
  /** Whose cable this is, e.g. `Client A`; used in the accessible name. */
  readonly owner?: string | undefined;
  /**
   * Whether the cable is plugged in (the switch position). Defaults to `state === 'online'`;
   * pass it when a plugged cable can still be reconnecting, so the switch shows what a click
   * will change while the state word reports the connection.
   */
  readonly plugged?: boolean | undefined;
  /** Called with the requested connection: true plugs the cable, false cuts it. */
  readonly onChange: (connected: boolean) => void;
  readonly disabled?: boolean | undefined;
  readonly className?: string | undefined;
}

/**
 * Per-client network switch drawn as a cable. Cutting it slides the two halves of the glyph
 * apart; reconnecting counts as not connected, so a click plugs it back in.
 */
export function CableToggle({
  state,
  meta,
  owner,
  plugged,
  onChange,
  disabled,
  className,
}: CableToggleProps) {
  const connected = plugged ?? state === 'online';
  const name = `${owner ? `${owner} network cable` : 'Network cable'}: ${SPOKEN[state]}`;
  return (
    <button
      type="button"
      role="switch"
      className={cx('ml-cable', className)}
      aria-checked={connected}
      aria-label={meta ? `${name}, ${meta}` : name}
      data-state={state}
      disabled={disabled}
      onClick={() => onChange(!connected)}
    >
      <svg className="ml-cable__glyph" viewBox="0 0 28 12" aria-hidden="true" focusable="false">
        <rect x="0" y="3" width="5" height="6" rx="1" />
        <rect x="23" y="3" width="5" height="6" rx="1" />
        <line className="ml-cable__l" x1="5" y1="6" x2="13.5" y2="6" />
        <line className="ml-cable__r" x1="14.5" y1="6" x2="23" y2="6" />
      </svg>
      <span className="ml-cable__state">{WORDS[state]}</span>
      {meta && <span className="ml-cable__meta">{meta}</span>}
    </button>
  );
}
