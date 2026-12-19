import {
  type Awareness,
  type CollaborativeDocument,
  type DocumentStore,
  UNTITLED,
  YjsDocument,
} from '@mergeline/editor';
import {
  DocumentCipher,
  generateSecret,
  type LockReason,
  RotationOutcomeUnknownError,
  SyncProvider,
  webSocketTransport,
} from '@mergeline/sync';
import { IndexedDbQueueStore } from '@mergeline/sync/idb';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { SyncState } from '../components/SyncStatus';
import {
  abandonRotation,
  beginRotation,
  candidates,
  getKey,
  isPlainVerified,
  isTrusted,
  type KeyRecord,
  markPlain,
  onKeysChanged,
  promoteKey,
  rejectKey,
  rejectPlainKey,
  sameBytes,
  stageKey,
  withDocumentLock,
} from '../e2e/keyStore';
import { capturedKeyStored } from '../e2e/link';
import { fetchRoomToken, roomUrl } from './relay';

/** End-to-end encryption of the open document, as the editor shows it. */
export type Encryption =
  | { readonly status: 'unknown' }
  | { readonly status: 'plain' }
  | { readonly status: 'locked'; readonly reason: LockReason }
  | {
      readonly status: 'encrypted';
      readonly key: KeyRecord;
      readonly fingerprint: string;
      /** Key epoch on the relay, once it answered. */
      readonly epoch: number | undefined;
    };

export interface SyncSnapshot {
  readonly state: SyncState;
  /** Local updates not yet acknowledged by the relay. */
  readonly queued: number;
  readonly encryption: Encryption;
  /** The relay accepted this browser (and its key) in this session. */
  readonly accepted: boolean;
  /**
   * Whether the document may be shown and edited: the relay accepted it, or this browser trusts
   * its key offline (it created the document, or the relay accepted the key before).
   */
  readonly open: boolean;
  /** Something to tell the user about the key, such as a link whose key was refused. */
  readonly notice: string | undefined;
  /** Replaces the document key (encrypted documents, while synced). */
  readonly rotateKey: () => Promise<void>;
  /** Tries a key typed or pasted into the locked state. */
  readonly unlock: (secret: Uint8Array) => Promise<void>;
}

type State = Omit<SyncSnapshot, 'rotateKey' | 'unlock' | 'notice'>;

const INITIAL = {
  state: 'local',
  queued: 0,
  encryption: { status: 'unknown' },
  accepted: false,
  open: false,
} as const satisfies State;

const LOCKED = {
  state: 'offline',
  queued: 0,
  encryption: { status: 'locked', reason: 'key-rejected' },
  accepted: false,
  open: false,
} as const satisfies State;

const LINK_REFUSED =
  'The key in the link you opened does not open this document (it may be outdated). This ' +
  'browser keeps the key it had.';

/** Shared map in the document that carries its title to collaborators. */
export const META_MAP = 'meta';

interface Active {
  readonly provider: SyncProvider;
  readonly docId: string;
  /** The key the provider uses; it changes when this tab rotates. */
  key: Uint8Array | undefined;
}

/**
 * Connects an open document to the relay once its local state has loaded, keeps its title in
 * sync through the document itself, and reports the sync state and the queue length. Presence
 * travels through the given awareness (see `usePresence`). Local edits never wait for this: they
 * are stored on the device first and delivered whenever the relay is reachable.
 *
 * Encrypted documents try their keys in order (a staged link key, the key, pending rotations)
 * and promote a key only after the relay accepted it; a refused one moves on to the next and
 * never deletes the key this browser had.
 */
export function useSync(
  doc: CollaborativeDocument | undefined,
  store: DocumentStore,
  awareness: Awareness | undefined,
): SyncSnapshot {
  const [snapshot, setSnapshot] = useState<State>(INITIAL);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  // Bumped to start over with another key (refused, rotated elsewhere, staged or unlocked).
  const [generation, setGeneration] = useState(0);
  const current = useRef<Active | undefined>(undefined);
  /** Keys the relay refused in this session, by document: never tried again unless pasted. */
  const refused = useRef(new Map<string, Set<string>>());

  useEffect(() => {
    if (!(doc instanceof YjsDocument) || !awareness) return;
    let provider: SyncProvider | undefined;
    let record: KeyRecord | undefined;
    /** The key this provider started with. */
    let started: Uint8Array | undefined;
    let trusted = false;
    let accepted = false;
    let handshake: { key: Uint8Array; record: KeyRecord } | undefined;
    let stopTitleSync: (() => void) | undefined;
    let cancelled = false;
    let refusedHere = refused.current.get(doc.id);
    if (!refusedHere) {
      refusedHere = new Set();
      refused.current.set(doc.id, refusedHere);
    }
    const refusedKeys = refusedHere;
    const usable = (next: KeyRecord | undefined) =>
      next ? candidates(next).filter((key) => !refusedKeys.has(hex(key))) : [];
    const restart = () => {
      if (!cancelled) setGeneration((n) => n + 1);
    };
    const activeKey = () =>
      current.current && current.current.provider === provider ? current.current.key : started;

    const update = () => {
      if (!provider || cancelled) return;
      const key = activeKey();
      const state: SyncState =
        provider.status === 'offline'
          ? 'offline'
          : provider.status === 'connecting' || provider.status === 'online'
            ? 'connecting'
            : provider.status;
      const encryption: Encryption = provider.locked
        ? { status: 'locked', reason: provider.locked }
        : key && provider.cipher
          ? {
              status: 'encrypted',
              key: shown(doc.id, record, key),
              fingerprint: provider.cipher.fingerprint,
              epoch: provider.keyEpoch,
            }
          : { status: 'plain' };
      const open = !provider.locked && (accepted || trusted);
      setSnapshot({ state, queued: provider.pendingUpdates, encryption, accepted, open });
    };

    const onAccepted = () => {
      if (cancelled) return;
      const confirmed = handshake;
      handshake = undefined;
      if (accepted && !confirmed) return;
      accepted = true;
      update();
      const key = activeKey();
      if (!key) {
        void markPlain(doc.id).catch(() => undefined);
      } else if (confirmed && sameBytes(confirmed.key, key)) {
        void promoteKey(doc.id, key, confirmed.record)
          .then((next) => {
            record = next;
            update();
          })
          .catch(() => undefined);
      }
    };

    const onLocked = (reason: LockReason) => {
      const key = activeKey();
      if (!key || (reason !== 'key-rejected' && reason !== 'plain-room')) {
        update();
        return;
      }
      // Try the next key; the refused one is never deleted if it is this browser's key.
      refusedKeys.add(hex(key));
      const wasStaged = record?.staged !== undefined && sameBytes(record.staged, key);
      const reject = reason === 'plain-room' ? rejectPlainKey : rejectKey;
      void reject(doc.id, key)
        .catch(() => undefined)
        .then(() => {
          if (cancelled) return;
          if (wasStaged) setNotice(LINK_REFUSED);
          restart();
        });
    };

    doc.whenLoaded
      .then(async () => {
        await capturedKeyStored();
        record = await getKey(doc.id);
        if (!record) {
          trusted = await isPlainVerified(doc.id).catch(() => false);
          return 'connect' as const;
        }
        const first = usable(record)[0];
        if (!first) return 'locked' as const;
        started = first;
        trusted = sameBytes(first, record.secret) && isTrusted(record);
        return { cipher: await DocumentCipher.create(doc.id, first) };
      })
      .then(
        (outcome) => {
          if (cancelled) return;
          if (outcome === 'locked') {
            // Every key this browser has was refused: wait for one that might work.
            setNotice(undefined);
            setSnapshot(LOCKED);
            return;
          }
          const cipher = outcome === 'connect' ? undefined : outcome.cipher;
          stopTitleSync = syncTitle(doc, store);
          provider = new SyncProvider(doc.ydoc, doc.id, webSocketTransport(roomUrl(doc.id)), {
            token: async () => {
              const key = activeKey();
              if (key) {
                // A pending rotation may still be in flight in another tab. Wait for it to
                // leave the lock before deciding which pending keys this connection can resolve.
                const before = await withDocumentLock(doc.id, () => getKey(doc.id));
                handshake = before && { key, record: before };
              }
              return fetchRoomToken(doc.id);
            },
            queue: new IndexedDbQueueStore(doc.id),
            awareness,
            ...(cipher ? { encryption: cipher } : {}),
          });
          current.current = { provider, docId: doc.id, key: started };
          provider.on('status', update);
          provider.on('pending', update);
          provider.on('locked', onLocked);
          provider.on('accepted', onAccepted);
          // The browser knows about lost connectivity before a half-open socket would time out.
          if (!navigator.onLine) provider.disconnect();
          update();
        },
        () => undefined,
      );

    // A key that changed elsewhere (another tab rotated, a link was opened, a key was pasted):
    // start over if it is now the first one worth trying.
    const stopKeys = onKeysChanged(() => {
      void getKey(doc.id).then(
        (next) => {
          if (cancelled) return;
          const first = usable(next)[0];
          const key = activeKey();
          if (first && (!key || !sameBytes(first, key))) {
            restart();
            return;
          }
          record = next;
          update();
        },
        () => undefined,
      );
    });
    const goOffline = () => provider?.disconnect();
    const goOnline = () => provider?.connect();
    window.addEventListener('offline', goOffline);
    window.addEventListener('online', goOnline);

    return () => {
      cancelled = true;
      stopKeys();
      window.removeEventListener('offline', goOffline);
      window.removeEventListener('online', goOnline);
      stopTitleSync?.();
      setSnapshot(INITIAL);
      if (current.current?.provider === provider) current.current = undefined;
      void provider?.destroyAsync();
    };
  }, [doc, store, awareness, generation]);

  const rotateKey = useCallback(async () => {
    const active = current.current;
    const from = active?.key;
    if (!active || !from) throw new Error('This document is not end-to-end encrypted.');
    const { provider, docId } = active;
    // One rotation per document at a time, across every tab of this browser.
    await withDocumentLock(docId, async () => {
      const secret = generateSecret();
      // Recorded first, and only if this tab's key is still the key: if the page dies after the
      // relay switched keys, the new key is not lost.
      await beginRotation(docId, from, secret);
      try {
        await provider.rotateKey(await DocumentCipher.create(docId, secret));
      } catch (error) {
        if (error instanceof RotationOutcomeUnknownError) {
          throw new Error(
            'The connection was lost before the relay confirmed the new key. Both keys stay in ' +
              'this browser, and the one the relay accepts is used when it reconnects.',
            { cause: error },
          );
        }
        // The rotation certainly did not happen: the old key stays the key.
        await abandonRotation(docId, secret).catch(() => undefined);
        throw new Error(`The key was not rotated: ${describe(error)}`, { cause: error });
      }
      if (current.current?.provider === provider) current.current.key = secret;
      // If this write fails the pending copy remains, and is promoted on the next connection.
      await promoteKey(docId, secret).catch(() => undefined);
    });
  }, []);

  const docId = doc?.id;
  const unlock = useCallback(
    async (secret: Uint8Array) => {
      if (!docId) return;
      // Pasted on purpose: try it even if it was refused before.
      refused.current.get(docId)?.delete(hex(secret));
      setNotice(undefined);
      await stageKey(docId, secret);
      setGeneration((n) => n + 1);
    },
    [docId],
  );

  return { ...snapshot, notice, rotateKey, unlock };
}

/** The record to show for the key in use (a staged or pending key has none of its own yet). */
function shown(docId: string, record: KeyRecord | undefined, key: Uint8Array): KeyRecord {
  if (record && sameBytes(record.secret, key)) return record;
  return { docId, secret: key, addedAt: Date.now(), source: 'link' };
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Mirrors the document title between the local document list and the shared `meta` map, so a
 * rename reaches collaborators like any other edit. An untouched "Untitled" never overwrites a
 * title that is already shared; a rename to "Untitled" (or a cleared title) does.
 */
export function syncTitle(
  doc: Pick<YjsDocument, 'id' | 'ydoc'>,
  store: Pick<DocumentStore, 'get' | 'rename' | 'subscribe'>,
): () => void {
  const meta = doc.ydoc.getMap<unknown>(META_MAP);
  // The local title last seen, so a change to it can be told apart from an untouched title.
  let seen: string | undefined;

  const pushLocal = () => {
    void store.get(doc.id).then(
      (local) => {
        if (!local) return;
        const renamed = seen !== undefined && local.title !== seen;
        seen = local.title;
        const shared = meta.get('title');
        if (shared === local.title) return;
        if (!renamed && local.title === UNTITLED) {
          // A fresh local copy of a shared document: adopt the shared title.
          if (typeof shared === 'string') void store.rename(doc.id, shared).catch(() => undefined);
          return;
        }
        meta.set('title', local.title);
      },
      () => undefined,
    );
  };

  const onShared = (event: { transaction: { local: boolean } }) => {
    if (event.transaction.local) return;
    const shared = meta.get('title');
    if (typeof shared === 'string') void store.rename(doc.id, shared).catch(() => undefined);
  };

  meta.observe(onShared);
  const unsubscribe = store.subscribe(pushLocal);
  pushLocal();
  return () => {
    meta.unobserve(onShared);
    unsubscribe();
  };
}
