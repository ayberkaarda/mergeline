import { CONTENT_FIELD } from '@mergeline/editor';
import * as Y from 'yjs';

/**
 * Canonical text of a replica's state: its state vector (sorted by client) and its content as
 * XML. Two replicas that have integrated the same operations produce the same string, whatever
 * order the operations arrived in.
 */
export function canonicalState(doc: Y.Doc): string {
  const vector = [...Y.decodeStateVector(Y.encodeStateVector(doc)).entries()]
    .sort(([a], [b]) => a - b)
    .map(([client, clock]) => `${client}:${clock}`)
    .join(',');
  return `${vector}|${doc.getXmlFragment(CONTENT_FIELD).toJSON()}`;
}

/** 64-bit FNV-1a over UTF-8, as 16 hex digits. Small, synchronous and stable across runs. */
export function hash64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
}

/** Hash of a replica's state; equal hashes mean equal documents. */
export const stateHash = (doc: Y.Doc): string => hash64(canonicalState(doc));

/** What the convergence verdict needs to know about one replica. */
export interface ReplicaState {
  /** Replica letter, e.g. `A`. */
  readonly letter: string;
  readonly hash: string;
  /** Whether its network cable is plugged in. */
  readonly connected: boolean;
  /** Whether its provider is connected and has every local update acknowledged. */
  readonly synced: boolean;
  /** Local updates not yet acknowledged by the relay. */
  readonly pending: number;
}

export type Verdict =
  | { readonly state: 'converged'; readonly hash: string }
  | { readonly state: 'syncing'; readonly inFlight: number }
  | {
      readonly state: 'diverged';
      readonly hashes: readonly { readonly client: string; readonly hash: string }[];
    };

/**
 * Converged when every replica has the same state and nothing is queued or travelling. While
 * connected replicas still have updates on their way the verdict is "syncing", with the count;
 * otherwise (a replica is cut off, or the network gave up for now) it is "diverged", with one
 * hash per group of identical replicas.
 */
export function verdict(replicas: readonly ReplicaState[], updatesOnWire: number): Verdict {
  const first = replicas[0];
  if (!first) return { state: 'converged', hash: hash64('') };
  const pending = replicas.reduce((sum, replica) => sum + replica.pending, 0);
  const equal = replicas.every((replica) => replica.hash === first.hash);
  if (equal && pending === 0 && updatesOnWire === 0) {
    return { state: 'converged', hash: first.hash };
  }
  const connected = replicas.filter((replica) => replica.connected);
  const connectedPending = connected.reduce((sum, replica) => sum + replica.pending, 0);
  const settling = connected.some((replica) => !replica.synced);
  if (updatesOnWire > 0 || connectedPending > 0 || (settling && !equal)) {
    return { state: 'syncing', inFlight: Math.max(1, updatesOnWire + connectedPending) };
  }
  if (equal) return { state: 'converged', hash: first.hash };
  const groups = new Map<string, string[]>();
  for (const replica of replicas) {
    groups.set(replica.hash, [...(groups.get(replica.hash) ?? []), replica.letter]);
  }
  return {
    state: 'diverged',
    hashes: [...groups].map(([hash, letters]) => ({ client: letters.join(' '), hash })),
  };
}
