import { type CollaborativeDocument, YjsDocument } from '@mergeline/editor';
import { SyncProvider, type SyncStatus, webSocketTransport } from '@mergeline/sync';
import { IndexedDbQueueStore } from '@mergeline/sync/idb';
import { useEffect, useState } from 'react';
import { createIdentity, fetchRoomToken, roomUrl } from './relay';

export interface SyncState {
  readonly status: SyncStatus;
  /** Other people (tabs) currently connected to the same document. */
  readonly peers: number;
}

const OFFLINE: SyncState = { status: 'offline', peers: 0 };

/**
 * Connects an open document to the relay once its local state has loaded, and reports the sync
 * status and how many collaborators are online. Local edits never wait for this: they are stored
 * on the device first and delivered whenever the relay is reachable.
 */
export function useSync(doc: CollaborativeDocument | undefined): SyncState {
  const [state, setState] = useState<SyncState>(OFFLINE);

  useEffect(() => {
    if (!(doc instanceof YjsDocument)) return;
    let provider: SyncProvider | undefined;
    let cancelled = false;

    const update = () => {
      if (!provider) return;
      const peers = [...provider.awareness.getStates().keys()].filter(
        (id) => id !== provider!.awareness.clientID,
      ).length;
      setState({ status: provider.status, peers });
    };

    doc.whenLoaded.then(
      () => {
        if (cancelled) return;
        provider = new SyncProvider(doc.ydoc, doc.id, webSocketTransport(roomUrl(doc.id)), {
          token: () => fetchRoomToken(doc.id),
          queue: new IndexedDbQueueStore(doc.id),
        });
        provider.awareness.setLocalStateField('user', createIdentity());
        provider.on('status', update);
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
      setState(OFFLINE);
      void provider?.destroyAsync();
    };
  }, [doc]);

  return state;
}
