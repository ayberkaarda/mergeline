import {
  Awareness,
  type CollaborativeDocument,
  listPeers,
  type PresenceOptions,
  type PresencePeer,
  type PresenceSlot,
  presenceUser,
  YjsDocument,
} from '@mergeline/editor';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { CaretRenderer } from './carets';
import { type Identity, identityStore } from './identity';

/** How often the peer list is checked for states that went stale without a removal. */
const STALE_CHECK_MS = 5000;

export interface Presence {
  /** Awareness to sync, once the document is open. */
  readonly awareness: Awareness | undefined;
  /** Carets and selections for the editor; stable for the lifetime of the open document. */
  readonly editor: PresenceOptions | undefined;
  /** Other collaborators in the document, validated, in order of arrival. */
  readonly peers: readonly PresencePeer[];
  readonly self: Identity;
  /** Whether the editor can be created: presence is set up, or the document has none. */
  readonly ready: boolean;
  readonly setIdentity: (change: { readonly name?: string; readonly slot?: PresenceSlot }) => void;
}

interface Session {
  readonly doc: CollaborativeDocument;
  readonly awareness: Awareness;
  readonly editor: PresenceOptions;
}

/** This browser's identity, following changes from any tab. */
export function useIdentity(): Identity {
  const store = identityStore();
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

/**
 * Presence for an open document: an awareness that carries this browser's identity and cursor,
 * the carets of everyone else, and the list of collaborators. The local state is withdrawn when
 * the page is hidden for good (tab closed, navigated away) and when the document closes.
 */
export function usePresence(doc: CollaborativeDocument | undefined): Presence {
  const self = useIdentity();
  const [current, setSession] = useState<Session | undefined>();
  // A session of a previous document is never handed out for the current one.
  const session = current?.doc === doc ? current : undefined;

  useEffect(() => {
    if (!(doc instanceof YjsDocument)) return;
    let active = true;
    let stop: (() => void) | undefined;
    doc.whenLoaded.then(
      () => {
        if (!active) return;
        const awareness = new Awareness(doc.ydoc);
        awareness.setLocalStateField('user', presenceUser(identityStore().get()));
        const carets = new CaretRenderer(awareness);
        const detach = carets.attach();

        // Leaving the page (or entering the back-forward cache): tell the others right away
        // rather than when the relay notices the closed connection.
        const onHide = () => awareness.setLocalState(null);
        const onShow = (event: PageTransitionEvent) => {
          if (event.persisted && awareness.getLocalState() === null) {
            awareness.setLocalState({ user: presenceUser(identityStore().get()) });
          }
        };
        window.addEventListener('pagehide', onHide);
        window.addEventListener('pageshow', onShow);
        stop = () => {
          window.removeEventListener('pagehide', onHide);
          window.removeEventListener('pageshow', onShow);
          detach();
          // Clears the local state first, which the provider still sends as a removal.
          awareness.destroy();
        };
        setSession({ doc, awareness, editor: carets.options });
      },
      () => undefined,
    );
    return () => {
      active = false;
      stop?.();
      setSession(undefined);
    };
  }, [doc]);

  useEffect(() => {
    const awareness = session?.awareness;
    if (!awareness || awareness.getLocalState() === null) return;
    awareness.setLocalStateField('user', presenceUser(self));
  }, [session, self]);

  const peers = usePeers(session?.awareness);
  const setIdentity = useCallback(
    (change: { readonly name?: string; readonly slot?: PresenceSlot }) =>
      identityStore().set(change),
    [],
  );

  return {
    awareness: session?.awareness,
    editor: session?.editor,
    peers,
    self,
    ready: doc !== undefined && (!(doc instanceof YjsDocument) || session !== undefined),
    setIdentity,
  };
}

const NO_PEERS: readonly PresencePeer[] = [];

const peersKey = (peers: readonly PresencePeer[]) =>
  peers.map((peer) => `${peer.clientId}:${peer.slot}:${peer.editing}:${peer.name}`).join('\n');

/** Other collaborators, refreshed on every awareness change and when a state goes stale. */
export function usePeers(awareness: Awareness | undefined): readonly PresencePeer[] {
  const [peers, setPeers] = useState<readonly PresencePeer[]>(NO_PEERS);

  useEffect(() => {
    if (!awareness) return;
    let key = '';
    const update = () => {
      const next = listPeers(awareness);
      const nextKey = peersKey(next);
      if (nextKey === key) return;
      key = nextKey;
      setPeers(next.length === 0 ? NO_PEERS : next);
    };
    update();
    awareness.on('change', update);
    const timer = setInterval(update, STALE_CHECK_MS);
    return () => {
      awareness.off('change', update);
      clearInterval(timer);
      setPeers(NO_PEERS);
    };
  }, [awareness]);

  return peers;
}
