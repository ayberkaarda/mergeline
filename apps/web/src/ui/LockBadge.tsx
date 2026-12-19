import { cx } from './cx';
import { Icon } from './Icon';

/** on: end-to-end encrypted · off: plain (neutral, not a warning) · missing: key not in this browser. */
export type LockState = 'on' | 'off' | 'missing';

const LABELS: Record<LockState, string> = {
  on: 'End-to-end encrypted',
  off: 'Not encrypted',
  missing: 'Key missing',
};

export function LockBadge({
  state,
  label,
  className,
}: {
  readonly state: LockState;
  readonly label?: string | undefined;
  readonly className?: string | undefined;
}) {
  return (
    <span
      className={cx(
        'ml-lock',
        state === 'on' && 'ml-lock--on',
        state === 'missing' && 'ml-lock--missing',
        className,
      )}
      data-state={state}
    >
      <Icon name={state === 'on' ? 'lock' : state === 'off' ? 'unlock' : 'key'} />
      <span className="ml-lock__label">{label ?? LABELS[state]}</span>
    </span>
  );
}
