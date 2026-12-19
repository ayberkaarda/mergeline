import type { ReactNode } from 'react';
import { Icon, type IconName } from './Icon';

export interface ReplicaHash {
  /** Replica letter or short name, e.g. `A`. */
  readonly client: string;
  /** Hex digest of the replica's visible state. */
  readonly hash: string;
}

export type ConvergenceBadgeProps =
  | { readonly state: 'converged'; readonly hash: string }
  | { readonly state: 'syncing'; readonly inFlight: number }
  | { readonly state: 'diverged'; readonly hashes: readonly ReplicaHash[] };

/** First 8 hex digits in two groups of four: `7c2e91af…` → `7c2e 91af`. */
export function shortHash(hash: string): string {
  const hex = hash
    .replace(/[^0-9a-f]/gi, '')
    .toLowerCase()
    .slice(0, 8);
  return hex.length > 4 ? `${hex.slice(0, 4)} ${hex.slice(4)}` : hex;
}

const VERDICT: Record<ConvergenceBadgeProps['state'], { word: string; icon: IconName }> = {
  converged: { word: 'Converged', icon: 'check' },
  syncing: { word: 'Syncing', icon: 'refresh' },
  diverged: { word: 'Diverged', icon: 'close' },
};

function evidence(props: ConvergenceBadgeProps): ReactNode {
  switch (props.state) {
    case 'converged':
      return <b>{shortHash(props.hash)}</b>;
    case 'syncing':
      return `${props.inFlight} ${props.inFlight === 1 ? 'update' : 'updates'} in flight`;
    case 'diverged':
      return props.hashes.map((replica, index) => (
        <span key={replica.client} className="ml-converge__replica">
          {index > 0 && <span className="ml-neq">≠ </span>}
          {replica.client} {shortHash(replica.hash)}
        </span>
      ));
  }
}

/**
 * Verdict on whether every replica shows the same document, with the evidence: one state hash
 * when converged, the in-flight count while syncing, one hash per replica when diverged.
 */
export function ConvergenceBadge(props: ConvergenceBadgeProps) {
  const verdict = VERDICT[props.state];
  return (
    <div className="ml-converge" data-state={props.state} role="status">
      <span className="ml-converge__verdict">
        <Icon name={verdict.icon} />
        {verdict.word}
      </span>
      <span className="ml-converge__hash">{evidence(props)}</span>
    </div>
  );
}
