import type { AnyExtension } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { IndexeddbPersistence, clearDocument } from 'y-indexeddb';
import * as Y from 'yjs';
import type { CollaborativeDocument, DocumentEngine, SaveState } from './document';
import { transactionDone } from './idb';

/** Name of the shared XML fragment that holds the editor content. */
export const CONTENT_FIELD = 'content';

const DB_PREFIX = 'mergeline-doc-';
const UPDATES_STORE = 'updates';

/** IndexedDB database name used for the content of a document. */
export function contentDatabaseName(id: string): string {
  return `${DB_PREFIX}${id}`;
}

/**
 * Yjs-backed document persisted with `y-indexeddb`.
 *
 * `y-indexeddb` writes every update in its own read-write transaction on the `updates` store but
 * does not report when that write has committed. Read-write transactions with overlapping scope
 * run in the order they were created, so after each update this class opens an empty read-write
 * transaction on the same store: once it completes, the update written before it has committed
 * too. Only then is the document reported as `saved`.
 */
export class YjsDocument implements CollaborativeDocument {
  readonly id: string;
  readonly ydoc: Y.Doc;
  readonly whenLoaded: Promise<void>;

  readonly #persistence: IndexeddbPersistence;
  readonly #listeners = new Set<(state: SaveState) => void>();
  #state: SaveState = 'loading';
  #pending: Promise<void> = Promise.resolve();
  #inFlight = 0;
  #failed = false;
  #destroyed = false;

  constructor(id: string) {
    this.id = id;
    this.ydoc = new Y.Doc();
    // Must be created before the update listener below, so its write is queued first.
    this.#persistence = new IndexeddbPersistence(contentDatabaseName(id), this.ydoc);
    this.ydoc.on('update', this.#onUpdate);
    this.whenLoaded = this.#persistence.whenSynced.then(() => {
      if (this.#inFlight === 0 && !this.#failed) this.#setState('saved');
    });
  }

  get saveState(): SaveState {
    return this.#state;
  }

  onSaveStateChange(listener: (state: SaveState) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  flush(): Promise<void> {
    return this.#pending;
  }

  editorBinding(): AnyExtension[] {
    return [Collaboration.configure({ document: this.ydoc, field: CONTENT_FIELD })];
  }

  toPlainText(): string {
    return fragmentToPlainText(this.ydoc.getXmlFragment(CONTENT_FIELD));
  }

  async destroy(): Promise<void> {
    if (this.#destroyed) return;
    this.#destroyed = true;
    try {
      await this.#pending;
    } catch {
      // The failure was already reported through the save state.
    }
    this.ydoc.off('update', this.#onUpdate);
    await this.#persistence.destroy();
    this.ydoc.destroy();
    this.#listeners.clear();
  }

  readonly #onUpdate = (_update: Uint8Array, origin: unknown): void => {
    // Updates loaded from IndexedDB are already stored.
    if (origin === this.#persistence) return;
    this.#inFlight += 1;
    this.#setState('saving');
    const barrier = this.#barrier();
    const pending = Promise.all([this.#pending, barrier]).then(() => undefined);
    // Callers observe failures through flush() and the save state; avoid unhandled rejections.
    pending.catch(() => undefined);
    this.#pending = pending;
    barrier.then(
      () => this.#settle(false),
      () => this.#settle(true),
    );
  };

  #barrier(): Promise<void> {
    return this.#persistence.whenSynced.then(() => {
      const db = this.#persistence.db;
      if (!db) throw new Error('Document storage is closed');
      return transactionDone(db.transaction([UPDATES_STORE], 'readwrite'));
    });
  }

  #settle(failed: boolean): void {
    this.#inFlight -= 1;
    if (failed) this.#failed = true;
    if (this.#failed) {
      this.#setState('error');
    } else if (this.#inFlight === 0 && this.#persistence.synced) {
      this.#setState('saved');
    }
  }

  #setState(state: SaveState): void {
    if (this.#state === state) return;
    this.#state = state;
    for (const listener of this.#listeners) listener(state);
  }
}

const BLOCK_SEPARATOR = '\n';

function fragmentToPlainText(fragment: Y.XmlFragment | Y.XmlElement): string {
  const lines: string[] = [];
  for (const child of fragment.toArray()) {
    if (child instanceof Y.XmlText) {
      lines.push(xmlTextToPlain(child));
    } else if (child instanceof Y.XmlElement) {
      const hasBlocks = child.toArray().some((c) => c instanceof Y.XmlElement);
      if (hasBlocks) {
        lines.push(fragmentToPlainText(child));
      } else {
        lines.push(
          child
            .toArray()
            .map((c) => (c instanceof Y.XmlText ? xmlTextToPlain(c) : ''))
            .join(''),
        );
      }
    }
  }
  return lines.join(BLOCK_SEPARATOR);
}

function xmlTextToPlain(text: Y.XmlText): string {
  return (text.toDelta() as { insert?: unknown }[])
    .map((op) => (typeof op.insert === 'string' ? op.insert : ''))
    .join('');
}

/** {@link DocumentEngine} backed by Yjs and `y-indexeddb`. */
export const yjsEngine: DocumentEngine = {
  open: (id) => new YjsDocument(id),
  remove: (id) => clearDocument(contentDatabaseName(id)),
};
