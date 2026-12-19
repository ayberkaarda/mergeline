import { type DocumentMeta, MAX_TITLE_LENGTH } from '@mergeline/editor';
import { useEffect, useState, type FormEvent } from 'react';
import { Link } from '../components/Link';
import { createEncryptedDocument } from '../e2e/createDocument';
import { deleteKey, encryptedIds, onKeysChanged } from '../e2e/keyStore';
import { useDocumentList } from '../hooks';
import { navigate, routePath } from '../router';
import { describeError, useStore } from '../storeContext';
import { formatFullTime, formatShortTime } from '../time';
import { Button, DocListRow, Icon, Input, InputGroup } from '../ui';

/** Documents stored in this browser, shown as the sidebar next to the editor. */
export function DocumentListPage({ currentId }: { readonly currentId?: string | undefined }) {
  const store = useStore();
  const documents = useDocumentList(store);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState('');
  const encrypted = useEncryptedIds();

  const create = async () => {
    setCreating(true);
    setError(null);
    try {
      // New documents are end-to-end encrypted: the key exists before the document does.
      const meta = await createEncryptedDocument(store);
      navigate(routePath({ name: 'editor', id: meta.id }));
    } catch (e) {
      setError(describeError(e));
    } finally {
      setCreating(false);
    }
  };

  const needle = query.trim().toLocaleLowerCase();
  const visible =
    documents.status === 'ready'
      ? documents.value.filter((meta) => meta.title.toLocaleLowerCase().includes(needle))
      : [];

  return (
    <aside className="sc-side documents" aria-labelledby="documents-title">
      <div className="sc-side__head documents__header">
        <Button
          variant="primary"
          icon="plus"
          className="documents__new"
          onClick={() => void create()}
          disabled={creating}
        >
          New document
        </Button>
        <InputGroup
          icon="search"
          type="search"
          placeholder="Search documents"
          aria-label="Search documents"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>

      <h1 id="documents-title" className="sc-sectionlabel documents__title">
        Documents in this browser
      </h1>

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
          No documents yet. Documents are stored on this device and sync through the relay whenever
          you are online.
        </p>
      )}
      {documents.status === 'ready' && documents.value.length > 0 && visible.length === 0 && (
        <p className="documents__empty">No titles match “{query.trim()}”.</p>
      )}
      {visible.length > 0 && (
        <ul className="sc-side__list documents__list" aria-label="Documents">
          {visible.map((meta) => (
            <DocumentRow
              key={meta.id}
              meta={meta}
              encrypted={encrypted.has(meta.id)}
              current={meta.id === currentId}
              onError={setError}
            />
          ))}
        </ul>
      )}

      <div className="sc-side__foot documents__foot">
        <Icon name="database" size="sm" />
        {documents.status === 'ready'
          ? `${documents.value.length} ${documents.value.length === 1 ? 'document' : 'documents'} in IndexedDB`
          : 'IndexedDB'}
      </div>
    </aside>
  );
}

type RowMode = 'view' | 'rename' | 'confirm-delete';

/** Ids of the documents this browser holds an end-to-end encryption key for. */
function useEncryptedIds(): Set<string> {
  const [ids, setIds] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    let active = true;
    const load = () =>
      void encryptedIds().then(
        (next) => active && setIds(next),
        () => undefined,
      );
    load();
    const stop = onKeysChanged(load);
    return () => {
      active = false;
      stop();
    };
  }, []);
  return ids;
}

function DocumentRow({
  meta,
  encrypted,
  current,
  onError,
}: {
  readonly meta: DocumentMeta;
  readonly encrypted: boolean;
  readonly current: boolean;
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
          <Input
            className="document-row__input"
            aria-label="Document title"
            value={draft}
            maxLength={MAX_TITLE_LENGTH}
            autoFocus
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => event.key === 'Escape' && setMode('view')}
          />
          <div className="document-row__buttons">
            <Button type="submit" variant="primary" size="sm" disabled={busy}>
              Save
            </Button>
            <Button size="sm" onClick={() => setMode('view')}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <DocListRow
          as={Link}
          to={routePath({ name: 'editor', id: meta.id })}
          className="document-row__link"
          title={meta.title}
          encrypted={encrypted}
          current={current}
          time={
            <time
              dateTime={new Date(meta.updatedAt).toISOString()}
              title={formatFullTime(meta.updatedAt)}
            >
              {formatShortTime(meta.updatedAt)}
            </time>
          }
        />
      )}

      {mode === 'view' && (
        <div className="document-row__actions">
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            icon="pencil"
            aria-label={`Rename ${meta.title}`}
            title="Rename"
            onClick={startRename}
          />
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            icon="trash"
            className="document-row__delete"
            aria-label={`Delete ${meta.title}`}
            title="Delete"
            onClick={() => setMode('confirm-delete')}
          />
        </div>
      )}

      {mode === 'confirm-delete' && (
        <div className="document-row__confirm" role="group" aria-label="Confirm delete">
          <span className="document-row__confirm-text">Delete “{meta.title}” for good?</span>
          <div className="document-row__buttons">
            <Button
              variant="danger"
              size="sm"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await store.delete(meta.id);
                  // The key goes with the document: this browser no longer opens it.
                  await deleteKey(meta.id).catch(() => undefined);
                })
              }
            >
              Confirm delete
            </Button>
            <Button size="sm" onClick={() => setMode('view')}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </li>
  );
}
