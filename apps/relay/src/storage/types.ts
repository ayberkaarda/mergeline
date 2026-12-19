/** One CRDT update as appended to a document's log. */
export interface UpdateRecord {
  docId: string;
  /** Per-document sequence number, starting at 1. Never reused, even after pruning. */
  seq: number;
  bytes: Uint8Array;
  clientId: string;
  /** Milliseconds since the Unix epoch. */
  createdAt: number;
}

/** A compacted document state covering every update with `seq <= uptoSeq`. */
export interface SnapshotRecord {
  docId: string;
  uptoSeq: number;
  bytes: Uint8Array;
}

export interface ReadUpdatesOptions {
  /** Most updates to return in one page. */
  limit?: number;
  /**
   * Byte budget for the page. The first update is always returned, even when it alone exceeds
   * the budget, so a reader can always make progress.
   */
  maxBytes?: number;
}

/** One page of a document's update log. */
export interface UpdatePage {
  updates: UpdateRecord[];
  /** True when updates after the last returned one exist; read again from its `seq`. */
  hasMore: boolean;
}

export const DEFAULT_PAGE_LIMIT = 500;
export const DEFAULT_PAGE_BYTES = 4 * 1024 * 1024;

export function resolvePageOptions(options: ReadUpdatesOptions): Required<ReadUpdatesOptions> {
  const { limit = DEFAULT_PAGE_LIMIT, maxBytes = DEFAULT_PAGE_BYTES } = options;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`limit must be a positive integer, got ${limit}`);
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError(`maxBytes must be a positive integer, got ${maxBytes}`);
  }
  return { limit, maxBytes };
}

export type StorageKind = 'sqlite' | 'postgres';

/** Key record of an end-to-end encrypted document: its epoch and SHA-256 of the access proof. */
export interface RoomKeyRecord {
  epoch: number;
  verifier: Uint8Array;
  /** The recovery base: the oldest checkpoint kept, with every update after it. */
  baseSeq: number;
}

/** A client snapshot of an encrypted document (see `putSealedSnapshot`). */
export interface SealedCheckpointRecord {
  epoch: number;
  baseSeq: number;
  /** Exact bytes the relay verified for the base, or undefined at the start of the log. */
  baseSnapshot: Uint8Array | undefined;
  uptoSeq: number;
  snapshot: Uint8Array;
}

export interface KeyRotationRecord {
  fromEpoch: number;
  epoch: number;
  verifier: Uint8Array;
  uptoSeq: number;
  snapshot: Uint8Array;
}

/** Persistence for the relay's per-document update log and snapshots. */
export interface Storage {
  readonly kind: StorageKind;
  /** Applies pending schema migrations. Safe to call more than once. */
  migrate(): Promise<void>;
  /** Cheap liveness check used by the health endpoint. */
  ping(): Promise<void>;
  /**
   * Appends an update and returns the sequence number it was assigned. Numbers come from a
   * per-document counter, so they keep increasing after covered updates are pruned.
   */
  appendUpdate(docId: string, bytes: Uint8Array, clientId: string): Promise<number>;
  /** Returns the highest sequence number ever assigned for the document, or 0. */
  lastSeq(docId: string): Promise<number>;
  /** Reads one page of updates with `seq > afterSeq`, in sequence order. */
  readUpdates(docId: string, afterSeq: number, options?: ReadUpdatesOptions): Promise<UpdatePage>;
  /** Deletes updates with `seq <= uptoSeq` (after a snapshot covers them); returns the count. */
  pruneUpdates(docId: string, uptoSeq: number): Promise<number>;
  /**
   * Stores a snapshot and, in the same transaction, deletes the document's older snapshots. A
   * later snapshot for the same `uptoSeq` replaces the earlier one.
   */
  putSnapshot(docId: string, uptoSeq: number, bytes: Uint8Array): Promise<void>;
  /** Returns the snapshot with the highest `uptoSeq`, if any. */
  latestSnapshot(docId: string): Promise<SnapshotRecord | undefined>;
  /** Key record of an end-to-end encrypted document; `undefined` for a plain one. */
  roomKey(docId: string): Promise<RoomKeyRecord | undefined>;
  /**
   * Records the key of a document at epoch 0, only while it has no key and no stored data.
   * Returns whether it did.
   */
  claimRoomKey(docId: string, verifier: Uint8Array): Promise<boolean>;
  /**
   * In one transaction, and only if the key is still at `fromEpoch`: stores the new key and the
   * snapshot as the recovery base, and deletes older snapshots and the updates it covers.
   * Returns whether it did.
   */
  rotateRoomKey(docId: string, rotation: KeyRotationRecord): Promise<boolean>;
  /** The snapshot stored for exactly `uptoSeq`, if any. */
  snapshotAt(docId: string, uptoSeq: number): Promise<SnapshotRecord | undefined>;
  /**
   * In one transaction, checks the epoch and base bytes, stores the snapshot,
   * records `baseSeq` as the recovery base, and deletes every snapshot other than the base and
   * the new one, and every update up to the base. Returns whether it did.
   */
  putSealedSnapshot(docId: string, checkpoint: SealedCheckpointRecord): Promise<boolean>;
  close(): Promise<void>;
}
