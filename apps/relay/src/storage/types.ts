/** One CRDT update as appended to a document's log. */
export interface UpdateRecord {
  docId: string;
  /** Per-document sequence number, starting at 1 and increasing without gaps. */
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

export type StorageKind = 'sqlite' | 'postgres';

/** Persistence for the relay's per-document update log and snapshots. */
export interface Storage {
  readonly kind: StorageKind;
  /** Applies pending schema migrations. Safe to call more than once. */
  migrate(): Promise<void>;
  /** Cheap liveness check used by the health endpoint. */
  ping(): Promise<void>;
  /** Appends an update and returns the sequence number it was assigned. */
  appendUpdate(docId: string, bytes: Uint8Array, clientId: string): Promise<number>;
  /** Returns updates with `seq > afterSeq`, in sequence order. */
  updatesSince(docId: string, afterSeq: number): Promise<UpdateRecord[]>;
  /** Stores a snapshot; a later snapshot for the same `uptoSeq` replaces the earlier one. */
  putSnapshot(docId: string, uptoSeq: number, bytes: Uint8Array): Promise<void>;
  /** Returns the snapshot with the highest `uptoSeq`, if any. */
  latestSnapshot(docId: string): Promise<SnapshotRecord | undefined>;
  close(): Promise<void>;
}
