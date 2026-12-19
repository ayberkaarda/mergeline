import type { ReactNode } from 'react';
import { cx } from './cx';

/** Status colours only: ok (online, converged, acked), wait (queued, syncing), fail (offline). */
export type StatusTone = 'ok' | 'wait' | 'fail' | 'idle';

export interface StatusPillProps {
  readonly tone: StatusTone;
  /** Always a word: status never relies on colour alone. */
  readonly children: ReactNode;
  /** Drops the dot, for compact table cells. */
  readonly plain?: boolean | undefined;
  /** Announces changes politely (role="status"). */
  readonly live?: boolean | undefined;
  readonly title?: string | undefined;
  readonly className?: string | undefined;
}

export function StatusPill({ tone, children, plain, live, title, className }: StatusPillProps) {
  return (
    <span
      className={cx('ml-status', `ml-status--${tone}`, plain && 'ml-status--plain', className)}
      data-tone={tone}
      role={live ? 'status' : undefined}
      title={title}
    >
      {children}
    </span>
  );
}
