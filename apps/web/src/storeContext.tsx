import { DocumentStore, yjsEngine } from '@mergeline/editor';
import { createContext, use, useEffect, useState, type ReactNode } from 'react';

type StoreState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly store: DocumentStore }
  | { readonly status: 'error'; readonly message: string };

const StoreContext = createContext<DocumentStore | null>(null);

/** Opens the document store once and provides it to the tree. */
export function StoreProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<StoreState>({ status: 'loading' });

  useEffect(() => {
    let active = true;
    let opened: DocumentStore | undefined;
    DocumentStore.open({ engine: yjsEngine }).then(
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
