/**
 * Document secrets of end-to-end encrypted documents, kept in this browser's IndexedDB so the
 * owner can reopen a document and rebuild its share link. A secret never leaves the browser
 * except inside a share link the user copies. Clearing site data deletes it for good.
 *
 * Losing the only working key locks the owner out of a document for good, so a record changes
 * only in single IndexedDB transactions (atomic across tabs), and a key that has not been
 * accepted by the relay never replaces one that has: keys from links wait in `staged`, keys a
 * rotation may have switched to wait in `pending`, and either is promoted only once the relay
 * accepted it.
 */

export interface KeyRecord {
  readonly docId: string;
  /** The 32-byte document secret this browser uses. */
  readonly secret: Uint8Array;
  /** When this browser got the key: created it, opened a link carrying it, or rotated to it. */
  readonly addedAt: number;
  readonly source: 'created' | 'link' | 'rotated';
  /** When the relay last accepted `secret`; undefined while it never has. */
  readonly verifiedAt?: number | undefined;
  /**
   * Keys a rotation started here may have switched the document to, oldest first. Kept until a
   * connection shows which key the relay accepts, so a lost answer cannot lose the document.
   */
  readonly pending?: readonly Uint8Array[] | undefined;
  /** A key from a link or pasted by hand: tried first, promoted only once the relay accepts it. */
  readonly staged?: Uint8Array | undefined;
}

/** Unconfirmed rotations a document may have at once; more must wait for a connection. */
export const MAX_PENDING_KEYS = 4;

const DATABASE = 'mergeline-keys';
const VERSION = 2;
const STORE = 'keys';
/** Ids of plain documents the relay accepted as plain: they open offline without a check. */
const PLAIN = 'plain';
const CHANGED = 'mergeline:keys-changed';

let opening: Promise<IDBDatabase> | undefined;

function open(): Promise<IDBDatabase> {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'docId' });
      if (!db.objectStoreNames.contains(PLAIN)) db.createObjectStore(PLAIN, { keyPath: 'docId' });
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

function done(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('key store transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('key store transaction aborted'));
  });
}

/** Thrown by a change that refuses to apply to the record as it is now. */
export class KeyConflictError extends Error {
  override readonly name = 'KeyConflictError';
}

/**
 * Reads, changes and writes one record in a single readwrite transaction, so two tabs can never
 * interleave between the read and the write. `change` returns the new record, `null` to delete
 * it, or `undefined` to leave it; throwing aborts the transaction. Resolves with the record as
 * stored afterwards.
 */
export async function updateKey(
  docId: string,
  change: (current: KeyRecord | undefined) => KeyRecord | null | undefined,
): Promise<KeyRecord | undefined> {
  const db = await open();
  const tx = db.transaction(STORE, 'readwrite');
  const store = tx.objectStore(STORE);
  const finished = done(tx);
  let result: KeyRecord | undefined;
  let failure: unknown;
  let changed = false;
  const read = store.get(docId);
  read.onsuccess = () => {
    const current = normalize(read.result as StoredRecord | undefined);
    result = current;
    try {
      const next = change(current);
      if (next === null) {
        store.delete(docId);
        result = undefined;
        changed = true;
      } else if (next !== undefined) {
        store.put(toStored(next));
        result = next;
        changed = true;
      }
    } catch (error) {
      failure = error;
      tx.abort();
    }
  };
  try {
    await finished;
  } catch (error) {
    throw failure ?? error;
  }
  if (changed) announce();
  return result;
}

export async function getKey(docId: string): Promise<KeyRecord | undefined> {
  const db = await open();
  const tx = db.transaction(STORE, 'readonly');
  const request = tx.objectStore(STORE).get(docId);
  await done(tx);
  return normalize(request.result as StoredRecord | undefined);
}

/** Creates and stores the key of a new document; refuses to replace an existing one. */
export async function createKey(docId: string): Promise<KeyRecord> {
  const record: KeyRecord = {
    docId,
    secret: crypto.getRandomValues(new Uint8Array(32)),
    addedAt: Date.now(),
    source: 'created',
  };
  await updateKey(docId, (current) => {
    if (current) throw new KeyConflictError('this document already has a key');
    return record;
  });
  return record;
}

/**
 * Remembers a key from a link (or pasted by hand). Without a usable key it becomes the key;
 * otherwise it waits in `staged` and is tried first, and replaces the key only once the relay
 * accepts it, so an outdated or wrong link never overwrites a key that works.
 */
export function stageKey(docId: string, secret: Uint8Array): Promise<KeyRecord | undefined> {
  return updateKey(docId, (current) => {
    if (!current) return { docId, secret, addedAt: Date.now(), source: 'link' };
    if (sameBytes(current.secret, secret)) {
      return current.staged ? { ...current, staged: undefined } : undefined;
    }
    if (current.staged && sameBytes(current.staged, secret)) return undefined;
    if (!isTrusted(current)) {
      // Nothing known to work is replaced: an unconfirmed key from an earlier link.
      return { ...current, secret, addedAt: Date.now(), source: 'link', staged: undefined };
    }
    return { ...current, staged: secret };
  });
}

/**
 * The relay accepted `secret`: it becomes the key (if it was staged or pending), marked as
 * verified. For a reconnect, `beforeHandshake` is the record read while holding the document
 * lock before connecting. Clear only pending keys present in that record, since another tab can
 * start a new rotation between the handshake and the write.
 */
export function promoteKey(
  docId: string,
  secret: Uint8Array,
  beforeHandshake?: KeyRecord,
): Promise<KeyRecord | undefined> {
  return updateKey(docId, (current) => {
    if (
      beforeHandshake &&
      (!current ||
        (!sameBytes(current.secret, beforeHandshake.secret) && !sameBytes(current.secret, secret)))
    ) {
      return undefined;
    }
    const now = Date.now();
    if (!current) return { docId, secret, addedAt: now, source: 'link', verifiedAt: now };
    if (sameBytes(current.secret, secret)) {
      const staged =
        current.staged && !sameBytes(current.staged, secret) ? current.staged : undefined;
      const pending = beforeHandshake
        ? current.pending?.filter(
            (key) => !beforeHandshake.pending?.some((earlier) => sameBytes(earlier, key)),
          )
        : undefined;
      return {
        ...current,
        verifiedAt: now,
        staged,
        pending: pending?.length ? pending : undefined,
      };
    }
    const fromRotation = current.pending?.some((key) => sameBytes(key, secret)) ?? false;
    return {
      docId,
      secret,
      addedAt: now,
      source: fromRotation ? 'rotated' : 'link',
      verifiedAt: now,
    };
  });
}

/**
 * The relay refused `secret`: a staged or pending copy of it goes. The key itself stays, even
 * when refused: it may be the only copy of an old key someone still wants to compare.
 */
export function rejectKey(docId: string, secret: Uint8Array): Promise<KeyRecord | undefined> {
  return updateKey(docId, (current) => {
    if (!current) return undefined;
    const staged = current.staged && sameBytes(current.staged, secret) ? undefined : current.staged;
    const pending = current.pending?.filter((key) => !sameBytes(key, secret));
    if (staged === current.staged && pending?.length === current.pending?.length) return undefined;
    return { ...current, staged, pending: pending?.length ? pending : undefined };
  });
}

/**
 * Records `next` as a pending key before a rotation is sent, but only while `expected` is still
 * the key: a tab whose key is outdated (another tab rotated) cannot rotate on top of it.
 */
export function beginRotation(
  docId: string,
  expected: Uint8Array,
  next: Uint8Array,
): Promise<KeyRecord | undefined> {
  return updateKey(docId, (current) => {
    if (!current || !sameBytes(current.secret, expected)) {
      throw new KeyConflictError('The key changed in another tab. Reopen the document first.');
    }
    const pending = current.pending ?? [];
    if (pending.length >= MAX_PENDING_KEYS) {
      throw new KeyConflictError(
        'Earlier rotations are still unconfirmed. Reconnect to the relay before rotating again.',
      );
    }
    return { ...current, pending: [...pending, next] };
  });
}

/** Discards a link key after the relay identifies the document as plain. */
export function rejectPlainKey(docId: string, secret: Uint8Array): Promise<KeyRecord | undefined> {
  return updateKey(docId, (current) => {
    if (!current) return undefined;
    if (!isTrusted(current) && sameBytes(current.secret, secret)) return null;
    if (current.staged && sameBytes(current.staged, secret)) {
      return { ...current, staged: undefined };
    }
    return undefined;
  });
}

/** The rotation to `next` certainly did not happen: forget the pending key. */
export function abandonRotation(docId: string, next: Uint8Array): Promise<KeyRecord | undefined> {
  return rejectKey(docId, next);
}

export async function deleteKey(docId: string): Promise<void> {
  const db = await open();
  const tx = db.transaction([STORE, PLAIN], 'readwrite');
  tx.objectStore(STORE).delete(docId);
  tx.objectStore(PLAIN).delete(docId);
  await done(tx);
  announce();
}

/** Remembers that the relay accepted `docId` as a plain (not encrypted) document. */
export async function markPlain(docId: string): Promise<void> {
  const db = await open();
  const tx = db.transaction(PLAIN, 'readwrite');
  tx.objectStore(PLAIN).put({ docId, at: Date.now() });
  await done(tx);
}

export async function isPlainVerified(docId: string): Promise<boolean> {
  const db = await open();
  const tx = db.transaction(PLAIN, 'readonly');
  const request = tx.objectStore(PLAIN).count(docId);
  await done(tx);
  return request.result > 0;
}

/** Ids of every document this browser holds a key for. */
export async function encryptedIds(): Promise<Set<string>> {
  const db = await open();
  const tx = db.transaction(STORE, 'readonly');
  const request = tx.objectStore(STORE).getAllKeys();
  await done(tx);
  return new Set(request.result.map(String));
}

/**
 * Keys worth trying, in order: a staged key from a link first (the user just opened it), then
 * the key, then pending rotations, newest first.
 */
export function candidates(record: KeyRecord): Uint8Array[] {
  const ordered = [
    ...(record.staged ? [record.staged] : []),
    record.secret,
    ...[...(record.pending ?? [])].reverse(),
  ];
  return ordered.filter((key, i) => ordered.findIndex((other) => sameBytes(other, key)) === i);
}

/**
 * Whether the record's key may open the document before the relay confirms it (offline, say):
 * it was accepted before, or this browser created the document with it.
 */
export function isTrusted(record: KeyRecord): boolean {
  return record.verifiedAt !== undefined || record.source === 'created';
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

/**
 * Runs `work` while holding a per-document lock shared by every tab of this browser (Web Locks),
 * so two tabs never rotate the same document at once. Without Web Locks it simply runs; the
 * version check in {@link beginRotation} still refuses an outdated tab.
 */
export async function withDocumentLock<T>(docId: string, work: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (!locks) return work();
  return locks.request(`mergeline-key:${docId}`, work);
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/** As stored: older records may hold a single pending key. */
type StoredRecord = Omit<KeyRecord, 'pending'> & { pending?: Uint8Array | Uint8Array[] };

function normalize(stored: StoredRecord | undefined): KeyRecord | undefined {
  if (!stored) return undefined;
  const pending =
    stored.pending === undefined
      ? undefined
      : (Array.isArray(stored.pending) ? stored.pending : [stored.pending]).map(
          (key) => new Uint8Array(key),
        );
  return {
    docId: stored.docId,
    secret: new Uint8Array(stored.secret),
    addedAt: stored.addedAt,
    source: stored.source,
    ...(stored.verifiedAt !== undefined ? { verifiedAt: stored.verifiedAt } : {}),
    ...(pending?.length ? { pending } : {}),
    ...(stored.staged ? { staged: new Uint8Array(stored.staged) } : {}),
  };
}

function toStored(record: KeyRecord): StoredRecord {
  const { pending, staged, verifiedAt, ...rest } = record;
  return {
    ...rest,
    ...(verifiedAt !== undefined ? { verifiedAt } : {}),
    ...(pending?.length ? { pending: [...pending] } : {}),
    ...(staged ? { staged } : {}),
  };
}

function announce(): void {
  window.dispatchEvent(new Event(CHANGED));
  if (typeof BroadcastChannel === 'undefined') return;
  const channel = new BroadcastChannel(CHANGED);
  channel.postMessage('changed');
  channel.close();
}
