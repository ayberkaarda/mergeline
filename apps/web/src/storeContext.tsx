import { type DocumentEngine, DocumentStore, yjsEngine } from '@mergeline/editor';
import { purgeOutboundQueue } from '@mergeline/sync/idb';
import { createContext, use, useEffect, useState, type ReactNode } from 'react';

type StoreState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly store: DocumentStore }
  | { readonly status: 'error'; readonly message: string };

const StoreContext = createContext<DocumentStore | null>(null);

/**
 * The Yjs engine, plus: deleting a document also drops its unsent sync queue, so a document
 * created later under the same id cannot bring old edits back. Deletion is local to this device;
 * the relay keeps its copy, and opening the same link again downloads it.
 */
const engine: DocumentEngine = {
  open: (id) => yjsEngine.open(id),
  remove: async (id) => {
    await yjsEngine.remove(id);
    await purgeOutboundQueue(id);
  },
};

/** Opens the document store once and provides it to the tree. */
export function StoreProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<StoreState>({ status: 'loading' });

  useEffect(() => {
    let active = true;
    let opened: DocumentStore | undefined;
    DocumentStore.open({ engine }).then(
      (store) => {
        if (!active) {
          store.close();
          return;
        }
        opened = store;
        setState({ status: 'ready', store });
      },
      (error: unknown) => {
        if (active) setState({ status: 'error', message: describeError(error) });
      },
    );
    return () => {
      active = false;
      opened?.close();
    };
  }, []);

  if (state.status === 'loading') {
    return <p className="app-status">Opening local storage…</p>;
  }
  if (state.status === 'error') {
    return (
      <p className="app-status app-status--error" role="alert">
        Local storage is unavailable: {state.message}
      </p>
    );
  }
  return <StoreContext value={state.store}>{children}</StoreContext>;
}

export function useStore(): DocumentStore {
  const store = use(StoreContext);
  if (!store) throw new Error('useStore must be used inside <StoreProvider>');
  return store;
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
