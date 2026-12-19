import type { AnyExtension } from '@tiptap/core';

/**
 * Durability of local edits.
 *
 * - `loading`: the persisted state has not been read yet.
 * - `saving`: at least one local change is not yet committed to IndexedDB.
 * - `saved`: every local change so far has been committed.
 * - `error`: a write failed; the in-memory document still holds the change.
 */
export type SaveState = 'loading' | 'saving' | 'saved' | 'error';

/**
 * A single collaborative document, independent of the CRDT that backs it.
 *
 * The editor and the app only talk to this interface, so the Yjs implementation can later be
 * swapped for another engine (for example an own sequence CRDT compiled to WebAssembly) that
 * provides its own editor binding.
 */
export interface CollaborativeDocument {
  readonly id: string;
  /**
   * Resolves once the locally persisted state has been loaded into memory. Rejects when local
   * storage cannot be opened or read; open the document again to retry.
   */
  readonly whenLoaded: Promise<void>;
  /** Current durability of local edits. */
  readonly saveState: SaveState;
  /** Subscribes to {@link saveState} changes. Returns an unsubscribe function. */
  onSaveStateChange(listener: (state: SaveState) => void): () => void;
  /** Resolves once every change made so far is durably stored. Rejects if a write failed. */
  flush(): Promise<void>;
  /** After a failed write, stores the complete current state again. */
  retrySave(): void;
  /** TipTap extensions that bind an editor instance to this document. */
  editorBinding(): AnyExtension[];
  /** Plain-text rendering of the content, one line per block. */
  toPlainText(): string;
  /** Flushes pending writes and releases every resource held by the document. */
  destroy(): Promise<void>;
}

/** Creates and removes documents for one CRDT implementation. */
export interface DocumentEngine {
  /** Opens (or creates) the document with the given id and starts loading its local state. */
  open(id: string): CollaborativeDocument;
  /** Permanently deletes the locally stored content of a document. */
  remove(id: string): Promise<void>;
}
