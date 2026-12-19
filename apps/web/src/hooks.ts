import type {
  CollaborativeDocument,
  DocumentMeta,
  DocumentStore,
  SaveState,
} from '@mergeline/editor';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { describeError } from './storeContext';

export type Loadable<T> =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly value: T }
  | { readonly status: 'error'; readonly message: string };

/** Loads a value from the store and reloads it whenever the store changes. */
function useStoreQuery<T>(store: DocumentStore, query: () => Promise<T>): Loadable<T> {
  const [state, setState] = useState<Loadable<T>>({ status: 'loading' });

  useEffect(() => {
    let active = true;
    const load = () => {
      query().then(
        (value) => active && setState({ status: 'ready', value }),
        (error: unknown) => active && setState({ status: 'error', message: describeError(error) }),
      );
    };
    load();
    const unsubscribe = store.subscribe(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [store, query]);

  return state;
}

export function useDocumentList(store: DocumentStore): Loadable<DocumentMeta[]> {
  const query = useCallback(() => store.list(), [store]);
  return useStoreQuery(store, query);
}

export function useDocumentMeta(
  store: DocumentStore,
  id: string,
): Loadable<DocumentMeta | undefined> {
  const query = useCallback(() => store.get(id), [store, id]);
  return useStoreQuery(store, query);
}

/** Opens a document's content and keeps it open while the component is mounted. */
export function useOpenDocument(
  store: DocumentStore,
  id: string,
): Loadable<CollaborativeDocument> & { readonly id?: string } {
  const [state, setState] = useState<Loadable<CollaborativeDocument> & { id?: string }>({
    status: 'loading',
  });

  useEffect(() => {
    let active = true;
    const doc = store.engine.open(id);
    doc.whenLoaded.then(
      () => active && setState({ status: 'ready', value: doc, id }),
      (error: unknown) => active && setState({ status: 'error', message: describeError(error) }),
    );
    return () => {
      active = false;
      void doc.destroy();
    };
  }, [store, id]);

  // A document opened for a previous id is never handed out for the current one.
  if (state.status === 'ready' && state.id !== id) return { status: 'loading' };
  return state;
}

const noop = () => () => undefined;

export function useSaveState(doc: CollaborativeDocument | undefined): SaveState {
  const subscribe = useCallback(
    (onChange: () => void) => (doc ? doc.onSaveStateChange(onChange) : noop()),
    [doc],
  );
  const snapshot = () => doc?.saveState ?? 'loading';
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
