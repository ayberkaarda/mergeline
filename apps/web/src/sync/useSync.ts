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
  SyncProvider,
  webSocketTransport,
} from '@mergeline/sync';
import { IndexedDbQueueStore } from '@mergeline/sync/idb';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { SyncState } from '../components/SyncStatus';
import { getKey, type KeyRecord, putKey } from '../e2e/keyStore';
import { capturedKeyStored, sameBytes } from '../e2e/link';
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
  /** Replaces the document key (encrypted documents, while synced). */
  readonly rotateKey: () => Promise<void>;
  /** Stores a key typed or pasted into the locked state and tries again. */
  readonly unlock: (secret: Uint8Array) => Promise<void>;
}

const INITIAL = {
  state: 'local',
  queued: 0,
  encryption: { status: 'unknown' },
} as const satisfies Omit<SyncSnapshot, 'rotateKey' | 'unlock'>;

/** Shared map in the document that carries its title to collaborators. */
export const META_MAP = 'meta';

/**
 * Connects an open document to the relay once its local state has loaded, keeps its title in
 * sync through the document itself, and reports the sync state and the queue length. Presence
 * travels through the given awareness (see `usePresence`). Local edits never wait for this: they
 * are stored on the device first and delivered whenever the relay is reachable.
 */
export function useSync(
  doc: CollaborativeDocument | undefined,
  store: DocumentStore,
  awareness: Awareness | undefined,
): SyncSnapshot {
  const [snapshot, setSnapshot] = useState<Omit<SyncSnapshot, 'rotateKey' | 'unlock'>>(INITIAL);
  // Bumped to start over with a key that changed (rotated here or in another tab, or unlocked).
  const [generation, setGeneration] = useState(0);
  const current = useRef<{ provider: SyncProvider; key: KeyRecord } | undefined>(undefined);

  useEffect(() => {
    if (!(doc instanceof YjsDocument) || !awareness) return;
    let provider: SyncProvider | undefined;
    let key: KeyRecord | undefined;
    let cipher: DocumentCipher | undefined;
    let stopTitleSync: (() => void) | undefined;
    let cancelled = false;

    /** The key in use: the one loaded, or the one a rotation in this tab switched to. */
    const activeKey = () =>
      current.current && current.current.provider === provider ? current.current.key : key;

    const update = () => {
      if (!provider) return;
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
              key,
              fingerprint: provider.cipher.fingerprint,
              epoch: provider.keyEpoch,
            }
          : { status: 'plain' };
      setSnapshot({ state, queued: provider.pendingUpdates, encryption });
    };

    const onLocked = (reason: LockReason) => {
      void (async () => {
        // A rotation this browser started may have reached the relay without its answer: the
        // pending key then opens the document.
        const stored = await getKey(doc.id).catch(() => undefined);
        if (cancelled) return;
        if (reason === 'key-rejected' && stored?.pending) {
          await putKey({
            ...stored,
            secret: stored.pending,
            pending: undefined,
            source: 'rotated',
          });
          if (!cancelled) setGeneration((n) => n + 1);
          return;
        }
        // Another tab rotated the key, or a link brought a new one: start over with it.
        const inUse = activeKey();
        if (stored && (!inUse || !sameBytes(stored.secret, inUse.secret))) {
          setGeneration((n) => n + 1);
          return;
        }
        update();
      })();
    };

    doc.whenLoaded
      .then(async () => {
        await capturedKeyStored();
        key = await getKey(doc.id);
        cipher = key ? await DocumentCipher.create(doc.id, key.secret) : undefined;
      })
      .then(
        () => {
          if (cancelled) return;
          stopTitleSync = syncTitle(doc, store);
          provider = new SyncProvider(doc.ydoc, doc.id, webSocketTransport(roomUrl(doc.id)), {
            token: () => fetchRoomToken(doc.id),
            queue: new IndexedDbQueueStore(doc.id),
            awareness,
            ...(cipher ? { encryption: cipher } : {}),
          });
          if (key) current.current = { provider, key };
          provider.on('status', update);
          provider.on('pending', update);
          provider.on('locked', onLocked);
          // The browser knows about lost connectivity before a half-open socket would time out.
          if (!navigator.onLine) provider.disconnect();
          update();
        },
        () => undefined,
      );
    const goOffline = () => provider?.disconnect();
    const goOnline = () => provider?.connect();
    window.addEventListener('offline', goOffline);
    window.addEventListener('online', goOnline);

    return () => {
      cancelled = true;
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
    if (!active) throw new Error('This document is not end-to-end encrypted.');
    const { provider, key } = active;
    const secret = generateSecret();
    // Written first: if the page dies after the relay switched keys, the new key is not lost.
    await putKey({ ...key, pending: secret });
    try {
      await provider.rotateKey(await DocumentCipher.create(key.docId, secret));
    } catch (error) {
      await putKey({ ...key, pending: undefined }).catch(() => undefined);
      throw error;
    }
    const rotated: KeyRecord = { docId: key.docId, secret, addedAt: Date.now(), source: 'rotated' };
    await putKey(rotated);
    if (current.current?.provider === provider) {
      current.current = { provider, key: rotated };
      setSnapshot((previous) =>
        previous.encryption.status === 'encrypted'
          ? {
              ...previous,
              encryption: {
                status: 'encrypted',
                key: rotated,
                fingerprint: provider.cipher?.fingerprint ?? previous.encryption.fingerprint,
                epoch: provider.keyEpoch,
              },
            }
          : previous,
      );
    }
  }, []);

  const docId = doc?.id;
  const unlock = useCallback(
    async (secret: Uint8Array) => {
      if (!docId) return;
      await putKey({ docId, secret, addedAt: Date.now(), source: 'link' });
      setGeneration((n) => n + 1);
    },
    [docId],
  );

  return { ...snapshot, rotateKey, unlock };
}

/**
 * Mirrors the document title between the local document list and the shared `meta` map, so a
 * rename reaches collaborators like any other edit. An untouched "Untitled" never overwrites a
 * title that is already shared.
 */
export function syncTitle(
  doc: Pick<YjsDocument, 'id' | 'ydoc'>,
  store: Pick<DocumentStore, 'get' | 'rename' | 'subscribe'>,
): () => void {
  const meta = doc.ydoc.getMap<unknown>(META_MAP);

  const pushLocal = () => {
    void store.get(doc.id).then(
      (local) => {
        if (!local) return;
        const shared = meta.get('title');
        if (shared === local.title) return;
        if (shared === undefined && local.title === UNTITLED) return;
        if (typeof shared === 'string' && local.title === UNTITLED) {
          // A fresh local copy of a shared document: adopt the shared title.
          void store.rename(doc.id, shared).catch(() => undefined);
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
