/**
 * Document secrets of end-to-end encrypted documents, kept in this browser's IndexedDB so the
 * owner can reopen a document and rebuild its share link. A secret never leaves the browser
 * except inside a share link the user copies. Clearing site data deletes it for good.
 */

export interface KeyRecord {
  readonly docId: string;
  /** The 32-byte document secret. */
  readonly secret: Uint8Array;
  /** When this browser got the key: created it, opened a link carrying it, or rotated to it. */
  readonly addedAt: number;
  readonly source: 'created' | 'link' | 'rotated';
  /**
   * A key a rotation was about to switch to. Kept until the relay confirms the rotation, so a
   * crash in between cannot lose the document.
   */
  readonly pending?: Uint8Array | undefined;
}

const DATABASE = 'mergeline-keys';
const STORE = 'keys';
const CHANGED = 'mergeline:keys-changed';

let opening: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE, { keyPath: 'docId' });
    };
    request.onsuccess = () => {
      const db = request.result;
      // Another tab upgrading or deleting the database: let it, and reopen on next use.
      db.onversionchange = () => {
        db.close();
        opening = undefined;
      };
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error('could not open the key store'));
  }).catch((error: unknown) => {
    opening = undefined;
    throw error;
  });
  return opening;
}

async function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const request = work(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = () => reject(tx.error ?? new Error('key store transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('key store transaction aborted'));
  });
}

/** Creates and stores the key of a new document. */
export async function createKey(docId: string): Promise<KeyRecord> {
  const record: KeyRecord = {
    docId,
    secret: crypto.getRandomValues(new Uint8Array(32)),
    addedAt: Date.now(),
    source: 'created',
  };
  await putKey(record);
  return record;
}

export async function getKey(docId: string): Promise<KeyRecord | undefined> {
  const record = (await run('readonly', (store) => store.get(docId))) as KeyRecord | undefined;
  return record && { ...record, secret: new Uint8Array(record.secret) };
}

export async function putKey(record: KeyRecord): Promise<void> {
  const { pending, ...rest } = record;
  await run('readwrite', (store) => store.put(pending ? { ...rest, pending } : rest));
  announce();
}

export async function deleteKey(docId: string): Promise<void> {
  await run('readwrite', (store) => store.delete(docId));
  announce();
}

/** Ids of every document this browser holds a key for. */
export async function encryptedIds(): Promise<Set<string>> {
  const keys = await run('readonly', (store) => store.getAllKeys());
  return new Set(keys.map(String));
}

/** Called after any key changes in this tab or another one. */
export function onKeysChanged(listener: () => void): () => void {
  const channel =
    typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(CHANGED);
  channel?.addEventListener('message', listener);
  window.addEventListener(CHANGED, listener);
  return () => {
    channel?.close();
    window.removeEventListener(CHANGED, listener);
  };
}

function announce(): void {
  window.dispatchEvent(new Event(CHANGED));
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(CHANGED);
  channel.postMessage('changed');
  channel.close();
}
