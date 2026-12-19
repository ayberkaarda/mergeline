import { type DocumentMeta, MAX_TITLE_LENGTH } from '@mergeline/editor';
import { useState, type FormEvent } from 'react';
import { Link } from '../components/Link';
import { useDocumentList } from '../hooks';
import { navigate, routePath } from '../router';
import { describeError, useStore } from '../storeContext';

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function DocumentListPage() {
  const store = useStore();
  const documents = useDocumentList(store);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const create = async () => {
    setCreating(true);
    setError(null);
    try {
      const meta = await store.create();
      navigate(routePath({ name: 'editor', id: meta.id }));
    } catch (e) {
      setError(describeError(e));
      setCreating(false);
    }
  };

  return (
    <section className="documents" aria-labelledby="documents-title">
      <header className="documents__header">
        <h1 id="documents-title" className="documents__title">
          Documents
        </h1>
        <button
          type="button"
          className="button button--primary"
          onClick={() => void create()}
          disabled={creating}
        >
          New document
        </button>
      </header>

      {error && (
        <p className="documents__error" role="alert">
          {error}
        </p>
      )}

      {documents.status === 'loading' && <p className="documents__empty">Loading documents…</p>}
      {documents.status === 'error' && (
        <p className="documents__error" role="alert">
          Cannot read documents: {documents.message}
        </p>
      )}
      {documents.status === 'ready' && documents.value.length === 0 && (
        <p className="documents__empty">
          No documents yet. Everything you write stays on this device.
        </p>
      )}
      {documents.status === 'ready' && documents.value.length > 0 && (
        <ul className="documents__list" aria-label="Documents">
          {documents.value.map((meta) => (
            <DocumentRow key={meta.id} meta={meta} onError={setError} />
          ))}
        </ul>
      )}
    </section>
  );
}

type RowMode = 'view' | 'rename' | 'confirm-delete';

function DocumentRow({
  meta,
  onError,
}: {
  readonly meta: DocumentMeta;
  readonly onError: (message: string | null) => void;
}) {
  const store = useStore();
  const [mode, setMode] = useState<RowMode>('view');
  const [draft, setDraft] = useState(meta.title);
  const [busy, setBusy] = useState(false);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    onError(null);
    try {
      await action();
      setMode('view');
    } catch (e) {
      onError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  const submitRename = (event: FormEvent) => {
    event.preventDefault();
    void run(() => store.rename(meta.id, draft));
  };

  const startRename = () => {
    setDraft(meta.title);
    setMode('rename');
  };

  return (
    <li className={`document-row document-row--${mode}`} data-document-id={meta.id}>
      {mode === 'rename' ? (
        <form className="document-row__rename" onSubmit={submitRename}>
          <input
            className="input document-row__input"
            aria-label="Document title"
            value={draft}
            maxLength={MAX_TITLE_LENGTH}
            autoFocus
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => event.key === 'Escape' && setMode('view')}
          />
          <button type="submit" className="button button--primary" disabled={busy}>
            Save
          </button>
          <button type="button" className="button" onClick={() => setMode('view')}>
            Cancel
          </button>
        </form>
      ) : (
        <Link to={routePath({ name: 'editor', id: meta.id })} className="document-row__link">
          <span className="document-row__title">{meta.title}</span>
          <time className="document-row__time" dateTime={new Date(meta.updatedAt).toISOString()}>
            {dateFormat.format(meta.updatedAt)}
          </time>
        </Link>
      )}

      {mode === 'view' && (
        <div className="document-row__actions">
          <button
            type="button"
            className="button button--quiet"
            aria-label={`Rename ${meta.title}`}
            onClick={startRename}
          >
            Rename
          </button>
          <button
            type="button"
            className="button button--quiet button--danger"
            aria-label={`Delete ${meta.title}`}
            onClick={() => setMode('confirm-delete')}
          >
            Delete
          </button>
        </div>
      )}

      {mode === 'confirm-delete' && (
        <div className="document-row__confirm" role="group" aria-label="Confirm delete">
          <span className="document-row__confirm-text">Delete permanently?</span>
          <button
            type="button"
            className="button button--danger"
            disabled={busy}
            onClick={() => void run(() => store.delete(meta.id))}
          >
            Confirm delete
          </button>
          <button type="button" className="button" onClick={() => setMode('view')}>
            Cancel
          </button>
        </div>
      )}
    </li>
  );
}
