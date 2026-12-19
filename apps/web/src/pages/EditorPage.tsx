import {
  type CollaborativeDocument,
  type DocumentMeta,
  type SaveState,
  DocumentEditor,
  MAX_TITLE_LENGTH,
} from '@mergeline/editor';
import { useEffect, useRef, useState } from 'react';
import { Link } from '../components/Link';
import { LockedDocument } from '../e2e/LockedDocument';
import { ShareDialog } from '../e2e/ShareDialog';
import { SaveIndicator } from '../components/SaveIndicator';
import { SyncStatus } from '../components/SyncStatus';
import { useDocumentMeta, useOpenDocument, useSaveState } from '../hooks';
import { registerPendingWork } from '../pendingWork';
import { PresenceFaces } from '../presence/PresenceFaces';
import { usePresence } from '../presence/usePresence';
import { describeError, useStore } from '../storeContext';
import { useSync } from '../sync/useSync';
import { Button, Icon, LockBadge, type LockState } from '../ui';

/** Delay before content edits bump the document's "updated" time in the list. */
const TOUCH_DELAY_MS = 1000;
/** Delay before a title being typed is stored. */
const TITLE_SAVE_DELAY_MS = 400;

export function EditorPage({ id }: { readonly id: string }) {
  const store = useStore();
  const meta = useDocumentMeta(store, id);
  // Kept by id: the page stays mounted when the route moves to another document.
  const [deletedId, setDeletedId] = useState<string>();
  const [attempt, setAttempt] = useState(0);

  useEffect(
    () =>
      store.onDeleted((deleted) => {
        if (deleted === id) setDeletedId(deleted);
      }),
    [store, id],
  );

  if (deletedId === id) {
    return (
      <section className="notice editor-page editor-page--deleted" role="alert">
        <h1 className="notice__title editor-page__notice-title">Document deleted</h1>
        <p className="notice__text">
          This document was deleted, possibly in another tab. Editing has stopped.
        </p>
        <div className="notice__actions">
          <Link to="/" className="button">
            Back to documents
          </Link>
        </div>
      </section>
    );
  }
  if (meta.status === 'loading') return <p className="app-status">Loading…</p>;
  if (meta.status === 'error') {
    return (
      <p className="app-status app-status--error" role="alert">
        {meta.message}
      </p>
    );
  }
  if (!meta.value) return <JoinDocument id={id} />;
  return (
    <OpenDocument
      key={`${id}:${attempt}`}
      meta={meta.value}
      onRetry={() => setAttempt((n) => n + 1)}
    />
  );
}

/** Offered for ids this device does not know yet, such as a link shared by a collaborator. */
function JoinDocument({ id }: { readonly id: string }) {
  const store = useStore();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const join = () => {
    setBusy(true);
    store.ensure(id).then(
      () => setBusy(false),
      (e: unknown) => {
        setError(describeError(e));
        setBusy(false);
      },
    );
  };

  return (
    <section className="notice editor-page editor-page--join">
      <h1 className="notice__title editor-page__notice-title">Not on this device yet</h1>
      <p className="notice__text">
        This document is not stored here. Open it to start a local copy.
      </p>
      <div className="notice__actions editor-page__notice-actions">
        <button type="button" className="button button--primary" disabled={busy} onClick={join}>
          Open document
        </button>
        <Link to="/" className="button">
          Back to documents
        </Link>
      </div>
      {error && (
        <p className="app-status app-status--error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function OpenDocument({
  meta,
  onRetry,
}: {
  readonly meta: DocumentMeta;
  readonly onRetry: () => void;
}) {
  const store = useStore();
  const opened = useOpenDocument(store, meta.id);
  const doc = opened.status === 'ready' ? opened.value : undefined;
  const contentState = useSaveState(doc);
  const presence = usePresence(doc);
  const sync = useSync(doc, store, presence.awareness);
  const [titleDirty, setTitleDirty] = useState(false);
  const [sharing, setSharing] = useState(false);
  const { encryption } = sync;
  const locked = encryption.status === 'locked' ? encryption.reason : undefined;
  const lock: LockState | undefined =
    encryption.status === 'encrypted'
      ? 'on'
      : encryption.status === 'locked'
        ? 'missing'
        : encryption.status === 'plain'
          ? 'off'
          : undefined;

  useTouchOnSave(doc, meta.id);
  useEffect(() => (doc ? registerPendingWork(() => doc.flush()) : undefined), [doc]);

  const saveState: SaveState =
    contentState === 'saved' && titleDirty
      ? 'saving'
      : opened.status === 'error'
        ? 'error'
        : contentState;

  return (
    <article className="editor-page">
      <header className="sc-doctools editor-page__header">
        <nav className="sc-crumb editor-page__crumb" aria-label="Breadcrumb">
          <Link to="/" className="editor-page__back" aria-label="Back to documents">
            Documents
          </Link>
          <Icon name="chevronRight" size="sm" />
          <b aria-current="page">{meta.title}</b>
        </nav>
        <span className="sc-spacer" />
        <div className="editor-page__status">
          {!locked && (
            <SyncStatus state={sync.state} queued={sync.queued} peers={presence.peers.length} />
          )}
          {lock && <LockBadge state={lock} />}
          <PresenceFaces
            peers={presence.peers}
            self={presence.self}
            onChange={presence.setIdentity}
          />
          <Button
            icon="share"
            className="editor-page__share"
            disabled={encryption.status !== 'encrypted' && encryption.status !== 'plain'}
            onClick={() => setSharing(true)}
          >
            Share
          </Button>
        </div>
      </header>
      {locked && doc ? (
        <div className="sc-editor editor-page__scroll editor-page__scroll--locked">
          <LockedDocument docId={meta.id} reason={locked} onUnlock={sync.unlock} />
        </div>
      ) : doc && !sync.open && encryption.status !== 'unknown' ? (
        // Not shown, nor editable, before the relay accepts a key this browser has not used yet.
        <div className="sc-editor editor-page__scroll editor-page__scroll--locked">
          <section className="notice locked-document" aria-live="polite">
            <span className="notice__icon locked-document__icon" aria-hidden="true">
              <Icon name="key" />
            </span>
            <h1 className="notice__title">
              {encryption.status === 'encrypted' ? 'Checking the key' : 'Checking the document'}
            </h1>
            <p className="notice__text">{checkingText(encryption.status, sync.state)}</p>
          </section>
        </div>
      ) : (
        <div className="sc-editor editor-page__scroll">
          <div className="sc-page editor-page__page">
            {sync.notice && (
              <p className="app-status editor-page__notice" role="status">
                {sync.notice}
              </p>
            )}
            <TitleField meta={meta} onDirtyChange={setTitleDirty} />
            {opened.status === 'loading' && <p className="app-status">Opening document…</p>}
            {opened.status === 'error' && (
              <div className="editor-page__load-error" role="alert">
                <p className="app-status app-status--error">
                  Cannot read this document from local storage: {opened.message}
                </p>
                <button type="button" className="button" onClick={onRetry}>
                  Try again
                </button>
              </div>
            )}
            {doc && presence.ready && sync.open && (
              <DocumentEditor
                document={doc}
                className="editor-page__editor"
                presence={presence.editor}
                autoFocus
              />
            )}
          </div>
        </div>
      )}
      {sharing && (
        <ShareDialog
          docId={meta.id}
          title={meta.title}
          encryption={encryption}
          synced={sync.state === 'synced'}
          onRotate={sync.rotateKey}
          onClose={() => setSharing(false)}
        />
      )}
      <footer className="sc-statusbar editor-page__statusbar">
        <SaveIndicator state={saveState} onRetry={doc ? () => doc.retrySave() : undefined} />
        <span className="sc-spacer" />
        <span className="ml-mono" title={`Document id ${meta.id}`}>
          doc {meta.id.slice(0, 8)}
        </span>
      </footer>
    </article>
  );
}

function checkingText(status: string, state: string): string {
  const what =
    status === 'encrypted'
      ? 'This browser has not opened the document with this key before, so it opens once the relay accepts the key.'
      : 'The relay has not confirmed yet whether this document is encrypted, so it opens once the relay answers.';
  return state === 'offline' ? `${what} Reconnect to continue.` : what;
}

/**
 * Document title input. Typing is stored after a short pause, on blur, before an app update and
 * when the page is hidden. A store result only clears the pending state if no newer keystroke
 * happened meanwhile, so a slow write never overwrites what is being typed.
 */
function TitleField({
  meta,
  onDirtyChange,
}: {
  readonly meta: DocumentMeta;
  readonly onDirtyChange: (dirty: boolean) => void;
}) {
  const store = useStore();
  const [draft, setDraft] = useState(meta.title);
  const [dirty, setDirty] = useState(false);
  const [focused, setFocused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastTitle, setLastTitle] = useState(meta.title);

  const revision = useRef(0);
  const latest = useRef(meta.title);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const save = useRef<() => Promise<void>>(() => Promise.resolve());

  // Follow renames made elsewhere (the list, another tab) while nothing local is pending.
  if (meta.title !== lastTitle) {
    setLastTitle(meta.title);
    if (!dirty && !focused) setDraft(meta.title);
  }

  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

  useEffect(() => {
    save.current = async () => {
      if (timer.current) {
        clearTimeout(timer.current);
        timer.current = null;
      }
      const rev = revision.current;
      if (rev === 0) return;
      try {
        await store.rename(meta.id, latest.current);
        if (revision.current === rev) {
          revision.current = 0;
          setDirty(false);
          setError(null);
        }
      } catch (e) {
        setError(describeError(e));
        throw e;
      }
    };
  }, [store, meta.id]);

  useEffect(() => {
    const flush = () => save.current();
    const onHide = () => void flush().catch(() => undefined);
    const unregister = registerPendingWork(flush);
    window.addEventListener('pagehide', onHide);
    return () => {
      unregister();
      window.removeEventListener('pagehide', onHide);
      onHide();
    };
  }, []);

  const change = (value: string) => {
    setDraft(value);
    setDirty(true);
    latest.current = value;
    revision.current += 1;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(
      () => void save.current().catch(() => undefined),
      TITLE_SAVE_DELAY_MS,
    );
  };

  const blur = () => {
    setFocused(false);
    void save.current().then(
      () => store.get(meta.id).then((stored) => stored && !dirtyAfter() && setDraft(stored.title)),
      () => undefined,
    );
  };
  const dirtyAfter = () => revision.current !== 0;

  return (
    <div className="editor-page__title">
      <input
        className="editor-page__title-input"
        aria-label="Document title"
        placeholder="Untitled"
        value={draft}
        maxLength={MAX_TITLE_LENGTH}
        onChange={(event) => change(event.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={blur}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur();
          if (event.key === 'Escape') change(meta.title);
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
