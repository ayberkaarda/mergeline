import { CONTENT_FIELD } from '@mergeline/editor';
import * as Y from 'yjs';

/** Deleted ranges per client, sorted and merged, e.g. `4120:17+3`. */
function canonicalDeletes(doc: Y.Doc): string {
  const deletes = Y.createDeleteSetFromStructStore(doc.store);
  return [...deletes.clients.entries()]
    .sort(([a], [b]) => a - b)
    .map(([client, items]) => {
      const merged: { clock: number; len: number }[] = [];
      for (const { clock, len } of [...items].sort((a, b) => a.clock - b.clock)) {
        const last = merged.at(-1);
        if (last && clock <= last.clock + last.len) {
          last.len = Math.max(last.len, clock + len - last.clock);
        } else {
          merged.push({ clock, len });
        }
      }
      return `${client}:${merged.map((range) => `${range.clock}+${range.len}`).join(' ')}`;
    })
    .join(',');
}

/**
 * Canonical text of a replica's state: its state vector and delete set (sorted by client) and
 * its content as XML. Two replicas produce the same string exactly when they have integrated the
 * same insertions and the same deletions, whatever order these arrived in. Visible text alone is
 * not enough: two replicas that deleted different copies of a repeated character show the same
 * text but merge into something else.
 */
export function canonicalState(doc: Y.Doc): string {
  const vector = [...Y.decodeStateVector(Y.encodeStateVector(doc)).entries()]
    .sort(([a], [b]) => a - b)
    .map(([client, clock]) => `${client}:${clock}`)
    .join(',');
  return `${vector}|${canonicalDeletes(doc)}|${doc.getXmlFragment(CONTENT_FIELD).toJSON()}`;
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

/** Short fingerprint of a replica's state, for display; equality compares the full state. */
export const stateHash = (doc: Y.Doc): string => hash64(canonicalState(doc));

/** What the convergence verdict needs to know about one replica. */
export interface ReplicaState {
  /** Replica letter, e.g. `A`. */
  readonly letter: string;
  /** {@link canonicalState} of the replica; compared for equality. */
  readonly state: string;
  /** {@link stateHash} of the replica; shown as evidence. */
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
 * Converged only when every replica is connected and synced, nothing is queued or on the wire,
 * and all replicas hold the same canonical state. While connected replicas still have updates on
 * their way the verdict is "syncing", with the count. Otherwise it is "diverged", with one hash
 * per group of identical connected replicas; a cut-off replica is listed on its own, since its
 * state cannot be confirmed.
 */
export function verdict(replicas: readonly ReplicaState[], updatesOnWire: number): Verdict {
  const first = replicas[0];
  if (!first) return { state: 'converged', hash: hash64('') };
  const connected = replicas.filter((replica) => replica.connected);
  const connectedPending = connected.reduce((sum, replica) => sum + replica.pending, 0);
  const allSettled = replicas.every(
    (replica) => replica.connected && replica.synced && replica.pending === 0,
  );
  const equal = replicas.every((replica) => replica.state === first.state);
  if (allSettled && updatesOnWire === 0 && equal) {
    return { state: 'converged', hash: first.hash };
  }
  const settling = connected.some((replica) => !replica.synced);
  if (updatesOnWire > 0 || connectedPending > 0 || settling) {
    return { state: 'syncing', inFlight: Math.max(1, updatesOnWire + connectedPending) };
  }
  const groups = new Map<string, { letters: string[]; hash: string }>();
  for (const replica of replicas) {
    const key = replica.connected ? replica.state : `offline:${replica.letter}`;
    const group = groups.get(key) ?? { letters: [], hash: replica.hash };
    group.letters.push(replica.connected ? replica.letter : `${replica.letter} offline`);
    groups.set(key, group);
  }
  return {
    state: 'diverged',
    hashes: [...groups.values()].map(({ letters, hash }) => ({ client: letters.join(' '), hash })),
  };
}
