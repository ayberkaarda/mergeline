/** Identifies a single CRDT operation: the client that made it and that client's logical clock. */
export interface OpId {
  client: number;
  clock: number;
}

/** Formats an operation id the way the inspector displays it, e.g. `1234@7`. */
export function formatOpId({ client, clock }: OpId): string {
  return `${client}@${clock}`;
}

/** Orders operation ids by client first, then clock, matching the inspector's op log. */
export function compareOpIds(a: OpId, b: OpId): number {
  return a.client - b.client || a.clock - b.clock;
}
