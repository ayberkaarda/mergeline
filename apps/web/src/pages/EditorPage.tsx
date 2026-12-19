import {
  type CollaborativeDocument,
  type DocumentMeta,
  DocumentEditor,
  MAX_TITLE_LENGTH,
} from '@mergeline/editor';
import { useEffect, useRef, useState } from 'react';
import { Link } from '../components/Link';
import { SaveIndicator } from '../components/SaveIndicator';
import { useDocumentMeta, useOpenDocument, useSaveState } from '../hooks';
import { describeError, useStore } from '../storeContext';

/** Delay before content edits bump the document's "updated" time in the list. */
const TOUCH_DELAY_MS = 1000;

export function EditorPage({ id }: { readonly id: string }) {
  const store = useStore();
  const meta = useDocumentMeta(store, id);

  if (meta.status === 'loading') return <p className="app-status">Loading…</p>;
  if (meta.status === 'error') {
    return (
      <p className="app-status app-status--error" role="alert">
        {meta.message}
      </p>
    );
  }
  if (!meta.value) {
    return (
      <section className="editor-page editor-page--missing">
        <h1 className="editor-page__missing-title">Document not found</h1>
        <p>It may have been deleted on this device.</p>
        <Link to="/" className="button">
          Back to documents
        </Link>
      </section>
    );
  }
  return <OpenDocument key={id} meta={meta.value} />;
}

function OpenDocument({ meta }: { readonly meta: DocumentMeta }) {
  const store = useStore();
  const opened = useOpenDocument(store, meta.id);
  const doc = opened.status === 'ready' ? opened.value : undefined;
  const saveState = useSaveState(doc);

  useTouchOnSave(doc, meta.id);

  return (
    <article className="editor-page">
      <header className="editor-page__header">
        <Link to="/" className="editor-page__back">
          ← Documents
        </Link>
        <TitleField meta={meta} />
        <SaveIndicator state={saveState} />
      </header>
      {opened.status === 'loading' && <p className="app-status">Opening document…</p>}
      {opened.status === 'error' && (
        <p className="app-status app-status--error" role="alert">
          {opened.message}
        </p>
      )}
      {doc && <DocumentEditor document={doc} className="editor-page__editor" autoFocus />}
    </article>
  );
}

function TitleField({ meta }: { readonly meta: DocumentMeta }) {
  const store = useStore();
  const [draft, setDraft] = useState(meta.title);
  const [error, setError] = useState<string | null>(null);
  const [lastTitle, setLastTitle] = useState(meta.title);

  // Follow renames made elsewhere (for example from the list) while not editing.
  if (meta.title !== lastTitle) {
    setLastTitle(meta.title);
    setDraft(meta.title);
  }

  const commit = () => {
    if (draft === meta.title) return;
    store.rename(meta.id, draft).then(
      (next) => {
        setDraft(next.title);
        setError(null);
      },
      (e: unknown) => setError(describeError(e)),
    );
  };

  return (
    <div className="editor-page__title">
      <input
        className="input editor-page__title-input"
        aria-label="Document title"
        value={draft}
        maxLength={MAX_TITLE_LENGTH}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur();
          if (event.key === 'Escape') setDraft(meta.title);
        }}
      />
      {error && (
        <span className="editor-page__title-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

/** Bumps the document's update time after local changes have been saved. */
function useTouchOnSave(doc: CollaborativeDocument | undefined, id: string): void {
  const store = useStore();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!doc) return;
    let dirty = false;
    const unsubscribe = doc.onSaveStateChange((state) => {
      if (state === 'saving') dirty = true;
      if (state !== 'saved' || !dirty) return;
      dirty = false;
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        timer.current = null;
        void store.touch(id).catch(() => undefined);
      }, TOUCH_DELAY_MS);
    });
    return () => {
      unsubscribe();
      if (timer.current) {
        clearTimeout(timer.current);
        timer.current = null;
        void store.touch(id).catch(() => undefined);
      }
    };
  }, [doc, id, store]);
}
