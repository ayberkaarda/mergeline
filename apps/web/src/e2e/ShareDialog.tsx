import { useEffect, useId, useRef, useState } from 'react';
import { formatFullTime } from '../time';
import { Button, Icon } from '../ui';
import type { Encryption } from '../sync/useSync';
import { shareLink } from './link';

type RotateState = 'idle' | 'confirm' | 'rotating' | 'done';

/**
 * Share dialog of a document: the link (with the key after `#k=` for an encrypted document), the
 * key fingerprint and key rotation. A modal `<dialog>`, so focus, Escape and the backdrop come
 * from the browser.
 */
export function ShareDialog({
  docId,
  title,
  encryption,
  synced,
  onRotate,
  onClose,
}: {
  readonly docId: string;
  readonly title: string;
  readonly encryption: Encryption;
  /** Rotation needs a live, caught-up connection. */
  readonly synced: boolean;
  readonly onRotate: () => Promise<void>;
  readonly onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [copied, setCopied] = useState(false);
  const [rotate, setRotate] = useState<RotateState>('idle');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  const encrypted = encryption.status === 'encrypted';
  const link = encrypted
    ? shareLink(window.location.origin, docId, encryption.key.secret)
    : { base: `${window.location.origin}/d/${encodeURIComponent(docId)}`, key: '', full: '' };
  const full = link.full || link.base;

  const copy = async () => {
    setError(null);
    try {
      await navigator.clipboard.writeText(full);
      setCopied(true);
    } catch {
      setError('Could not reach the clipboard. Select the link and copy it by hand.');
    }
  };

  const runRotation = async () => {
    setRotate('rotating');
    setError(null);
    try {
      await onRotate();
      setRotate('done');
      setCopied(false);
    } catch (e) {
      setRotate('idle');
      setError(`The key was not rotated: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <dialog
      ref={dialog}
      className="sc-dialog share-dialog"
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={(event) => {
        // Never leave a rotation half-watched: Escape waits until it has finished.
        if (rotate === 'rotating') event.preventDefault();
      }}
    >
      <div className="sc-dialog__head">
        <h2 id={titleId}>Share “{title}”</h2>
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          icon="close"
          aria-label="Close"
          disabled={rotate === 'rotating'}
          onClick={() => dialog.current?.close()}
        />
      </div>

      <div className="share-dialog__intro">
        {encrypted ? (
          <div className="sc-e2e">
            <span className="sc-e2e__icon" aria-hidden="true">
              <Icon name="lock" />
            </span>
            <p className="share-dialog__explain">
              <b>End-to-end encrypted</b>
              The relay stores only ciphertext. The key travels in the link after <b>#</b>, a part
              browsers never send to a server.
            </p>
          </div>
        ) : (
          <div className="sc-e2e sc-e2e--plain">
            <span className="sc-e2e__icon" aria-hidden="true">
              <Icon name="unlock" />
            </span>
            <p className="share-dialog__explain">
              <b>Not encrypted</b>
              This document was created before end-to-end encryption, so the relay can read it. New
              documents are encrypted.
            </p>
          </div>
        )}
      </div>

      <div className="sc-dialog__sec">
        <span className="share-dialog__label" id={`${titleId}-link`}>
          Link
        </span>
        <div className="sc-link" role="group" aria-labelledby={`${titleId}-link`}>
          <span className="share-dialog__url" title={full}>
            <span className="sc-link__base">{link.base}</span>
            {link.key && <span className="sc-link__key">{link.key}</span>}
          </span>
          <Button
            variant="primary"
            size="sm"
            icon={copied ? 'check' : 'copy'}
            onClick={() => void copy()}
          >
            {copied ? 'Copied' : 'Copy link'}
          </Button>
        </div>
        <p className="sc-anno" role="status">
          <Icon name={rotate === 'done' ? 'check' : 'key'} size="sm" />
          {rotate === 'done' ? (
            <span>
              <b>Key rotated.</b> Send this new link to everyone who should keep access.
            </span>
          ) : encrypted ? (
            <span>
              <b>Everything after # is the key.</b> Anyone with the full link can read and edit.
              Send it over a channel you trust.
            </span>
          ) : (
            <span>Anyone with this link and access to the relay can read and edit.</span>
          )}
        </p>
      </div>

      {encryption.status === 'encrypted' && (
        <div className="sc-dialog__sec">
          <div className="sc-keyrow">
            <p className="sc-keyrow__meta">
              <code className="share-dialog__fingerprint">
                AES-GCM 256 · fingerprint {encryption.fingerprint}
              </code>
              <span>
                {keyOrigin(encryption.key.source)}{' '}
                <time dateTime={new Date(encryption.key.addedAt).toISOString()}>
                  {formatDay(encryption.key.addedAt)}
                </time>{' '}
                · kept only in this browser
              </span>
            </p>
            {rotate === 'confirm' ? (
              <span className="share-dialog__confirm">
                <Button size="sm" onClick={() => setRotate('idle')}>
                  Cancel
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  icon="refresh"
                  onClick={() => void runRotation()}
                >
                  Rotate now
                </Button>
              </span>
            ) : (
              <Button
                variant="danger"
                size="sm"
                icon="refresh"
                disabled={rotate === 'rotating' || !synced}
                title={synced ? undefined : 'Rotating needs a connection to the relay'}
                onClick={() => setRotate('confirm')}
              >
                {rotate === 'rotating' ? 'Rotating…' : 'Rotate key'}
              </Button>
            )}
          </div>
          <p className="sc-anno">
            <Icon name="warning" size="sm" />
            <span>
              {rotate === 'confirm' ? <b>Rotate the key? </b> : null}
              Rotating re-encrypts the document under a new key. Old links stop working; people need
              the new link. Their unsent edits wait in their browsers until they open it.
            </span>
          </p>
        </div>
      )}

      {error && (
        <p className="share-dialog__error" role="alert">
          {error}
        </p>
      )}

      <div className="sc-dialog__foot">
        <p className="share-dialog__foot-note">
          {encrypted
            ? 'Lost the key? Nobody, including the relay, can recover it. Clearing site data deletes it from this browser.'
            : 'The relay keeps a readable copy of this document.'}
        </p>
        <Button disabled={rotate === 'rotating'} onClick={() => dialog.current?.close()}>
          Done
        </Button>
      </div>
    </dialog>
  );
}

function keyOrigin(source: 'created' | 'link' | 'rotated'): string {
  switch (source) {
    case 'created':
      return 'Created in this browser';
    case 'link':
      return 'Received with a link';
    case 'rotated':
      return 'Rotated in this browser';
  }
}

function formatDay(time: number): string {
  const date = new Date(time);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return sameYear
    ? date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
    : formatFullTime(time);
}
