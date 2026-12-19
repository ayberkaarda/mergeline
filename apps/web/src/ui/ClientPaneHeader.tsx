import type { ReactNode } from 'react';
import { CableToggle, type CableState } from './CableToggle';
import { ClientChip, type ClientSlot } from './ClientChip';
import { Range } from './Range';

export interface NetworkConditions {
  /** Simulated one-way latency in milliseconds, 0–2000. */
  readonly latencyMs: number;
  /** Simulated packet drop in percent, 0–50. */
  readonly dropPercent: number;
  /** Extra random delay in milliseconds, 0–500; shown when set. */
  readonly jitterMs?: number | undefined;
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
  /** Called with the one field that changed, so quick successive changes never overwrite. */
  readonly onNetworkChange?: ((change: Partial<NetworkConditions>) => void) | undefined;
  /** Whether the cable is plugged in; see {@link CableToggle}. */
  readonly plugged?: boolean | undefined;
  /** Compact panes (four clients) hide the ranges; pass a control to reveal them instead. */
  readonly compact?: boolean | undefined;
  /** In a compact pane, shows the ranges after all (the reveal control was used). */
  readonly networkOpen?: boolean | undefined;
  /** Id for the ranges row, so a reveal control can point at it with `aria-controls`. */
  readonly networkId?: string | undefined;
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
  plugged,
  compact,
  networkOpen,
  networkId,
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
        <CableToggle
          state={cable}
          plugged={plugged}
          meta={cableMeta}
          owner={name}
          onChange={onCableChange}
        />
      </div>
      {network && (!compact || networkOpen) && (
        <div
          className={
            network.jitterMs === undefined
              ? 'ml-pane__controls'
              : 'ml-pane__controls ml-pane__controls--3'
          }
          id={networkId}
        >
          <Range
            label="Latency"
            value={network.latencyMs}
            min={0}
            max={2000}
            step={10}
            format={(v) => `${v} ms`}
            onChange={(latencyMs) => onNetworkChange?.({ latencyMs })}
            disabled={!onNetworkChange}
          />
          {network.jitterMs !== undefined && (
            <Range
              label="Jitter"
              value={network.jitterMs}
              min={0}
              max={500}
              step={10}
              format={(v) => `${v} ms`}
              onChange={(jitterMs) => onNetworkChange?.({ jitterMs })}
              disabled={!onNetworkChange}
            />
          )}
          <Range
            label="Drop"
            value={network.dropPercent}
            min={0}
            max={50}
            format={(v) => `${v} %`}
            onChange={(dropPercent) => onNetworkChange?.({ dropPercent })}
            disabled={!onNetworkChange}
          />
        </div>
      )}
    </div>
  );
}
