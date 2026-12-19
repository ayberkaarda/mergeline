import {
  type CollaborativeDocument,
  type DocumentStore,
  UNTITLED,
  YjsDocument,
} from '@mergeline/editor';
import { SyncProvider, webSocketTransport } from '@mergeline/sync';
import { IndexedDbQueueStore } from '@mergeline/sync/idb';
import { useEffect, useState } from 'react';
import type { SyncState } from '../components/SyncStatus';
import { createIdentity, fetchRoomToken, roomUrl } from './relay';

export interface SyncSnapshot {
  readonly state: SyncState;
  /** Local updates not yet acknowledged by the relay. */
  readonly queued: number;
  /** Other people (tabs) currently connected to the same document. */
  readonly peers: number;
}

const INITIAL: SyncSnapshot = { state: 'local', queued: 0, peers: 0 };

/** Shared map in the document that carries its title to collaborators. */
export const META_MAP = 'meta';

/**
 * Connects an open document to the relay once its local state has loaded, keeps its title in
 * sync through the document itself, and reports the sync state, the queue length and how many
 * collaborators are online. Local edits never wait for this: they are stored on the device first
 * and delivered whenever the relay is reachable.
 */
export function useSync(
  doc: CollaborativeDocument | undefined,
  store: DocumentStore,
): SyncSnapshot {
  const [snapshot, setSnapshot] = useState<SyncSnapshot>(INITIAL);

  useEffect(() => {
    if (!(doc instanceof YjsDocument)) return;
    let provider: SyncProvider | undefined;
    let stopTitleSync: (() => void) | undefined;
    let cancelled = false;

    const update = () => {
      if (!provider) return;
      const own = provider.awareness.clientID;
      const peers = [...provider.awareness.getStates().keys()].filter((id) => id !== own).length;
      const state: SyncState =
        provider.status === 'offline'
          ? 'offline'
          : provider.status === 'connecting' || provider.status === 'online'
            ? 'connecting'
            : provider.status;
      setSnapshot({ state, queued: provider.pendingUpdates, peers });
    };

    doc.whenLoaded.then(
      () => {
        if (cancelled) return;
        stopTitleSync = syncTitle(doc, store);
        provider = new SyncProvider(doc.ydoc, doc.id, webSocketTransport(roomUrl(doc.id)), {
          token: () => fetchRoomToken(doc.id),
          queue: new IndexedDbQueueStore(doc.id),
        });
        provider.awareness.setLocalStateField('user', createIdentity());
        provider.on('status', update);
        provider.on('pending', update);
        provider.awareness.on('change', update);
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
      void provider?.destroyAsync();
    };
  }, [doc, store]);

  return snapshot;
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
