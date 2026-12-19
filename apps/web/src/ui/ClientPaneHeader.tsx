import type { ReactNode } from 'react';
import { CableToggle, type CableState } from './CableToggle';
import { ClientChip, type ClientSlot } from './ClientChip';
import { Range } from './Range';

export interface NetworkConditions {
  /** Simulated one-way latency in milliseconds, 0–2000. */
  readonly latencyMs: number;
  /** Simulated packet drop in percent, 0–50. */
  readonly dropPercent: number;
}

export interface ClientPaneHeaderProps {
  readonly slot: ClientSlot;
  /** e.g. `Client A`. */
  readonly name: string;
  /** Yjs client id, shown in mono. */
  readonly clientId?: number | string | undefined;
  readonly cable: CableState;
  readonly cableMeta?: string | undefined;
  readonly onCableChange: (connected: boolean) => void;
  readonly network?: NetworkConditions | undefined;
  readonly onNetworkChange?: ((network: NetworkConditions) => void) | undefined;
  /** Compact panes (four clients) hide the ranges; pass a control to reveal them instead. */
  readonly compact?: boolean | undefined;
  readonly extra?: ReactNode | undefined;
}

/** Pane header for one simulated replica: identity, cable switch and network conditions. */
export function ClientPaneHeader({
  slot,
  name,
  clientId,
  cable,
  cableMeta,
  onCableChange,
  network,
  onNetworkChange,
  compact,
  extra,
}: ClientPaneHeaderProps) {
  return (
    <div className={compact ? 'ml-pane__head sc-panehead--compact' : 'ml-pane__head'}>
      <div className="ml-pane__row">
        <span className="ml-pane__title">
          <ClientChip slot={slot} />
          {name}
        </span>
        {clientId !== undefined && <span className="ml-pane__id ml-mono">id {clientId}</span>}
        <span className="ml-pane__spacer" />
        {extra}
        <CableToggle state={cable} meta={cableMeta} owner={name} onChange={onCableChange} />
      </div>
      {!compact && network && (
        <div className="ml-pane__controls">
          <Range
            label="Latency"
            value={network.latencyMs}
            min={0}
            max={2000}
            step={10}
            format={(v) => `${v} ms`}
            onChange={(latencyMs) => onNetworkChange?.({ ...network, latencyMs })}
            disabled={!onNetworkChange}
          />
          <Range
            label="Drop"
            value={network.dropPercent}
            min={0}
            max={50}
            format={(v) => `${v} %`}
            onChange={(dropPercent) => onNetworkChange?.({ ...network, dropPercent })}
            disabled={!onNetworkChange}
          />
        </div>
      )}
    </div>
  );
}
