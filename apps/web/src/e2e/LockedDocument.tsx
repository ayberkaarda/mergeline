import { type FormEvent, useState } from 'react';
import { Link } from '../components/Link';
import { Button, Icon, Input } from '../ui';
import type { LockReason } from '@mergeline/sync';
import { secretFromInput } from './link';

const COPY: Record<LockReason, { title: string; text: string }> = {
  'key-required': {
    title: 'This document is end-to-end encrypted',
    text: 'The link you opened has no key, so nothing can be shown. Ask for the full link: the part after # is the key, and only people who have it can read the document.',
  },
  'plain-room': {
    title: 'The relay reports a plain document',
    text: 'This browser still has an encryption key for this document.',
  },
  'key-rejected': {
    title: 'This key does not open the document',
    text: 'The key was rotated, or the link is incomplete. Ask for a fresh link; edits made here before stay in this browser and are sent once the right key is in.',
  },
};

/** Shown instead of the editor when the relay refuses this browser's key, or the lack of one. */
export function LockedDocument({
  docId,
  reason,
  onUnlock,
}: {
  readonly docId: string;
  readonly reason: LockReason;
  readonly onUnlock: (secret: Uint8Array) => Promise<void>;
}) {
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const copy = COPY[reason];

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const secret = secretFromInput(value, docId);
    if (!secret) {
      setError('That is not a link to this document with a key, nor a key.');
      return;
    }
    setBusy(true);
    setError(null);
    onUnlock(secret).then(
      () => setBusy(false),
      () => {
        setBusy(false);
        setError('Could not store the key in this browser.');
      },
    );
  };

  return (
    <section className="notice locked-document" aria-labelledby="locked-title">
      <span className="notice__icon locked-document__icon" aria-hidden="true">
        <Icon name="key" />
      </span>
      <h1 id="locked-title" className="notice__title">
        {copy.title}
      </h1>
      <p className="notice__text">{copy.text}</p>
      <form className="locked-document__form" onSubmit={submit}>
        <label className="ml-field__label" htmlFor="locked-key">
          Full link or key
        </label>
        <div className="locked-document__row">
          <Input
            id="locked-key"
            mono
            value={value}
            invalid={Boolean(error)}
            placeholder="https://…/d/…#k=…"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setValue(event.target.value)}
          />
          <Button type="submit" variant="primary" disabled={busy || value.trim() === ''}>
            Unlock
          </Button>
        </div>
        {error && (
          <span className="ml-field__hint ml-field__hint--error" role="alert">
            {error}
          </span>
        )}
      </form>
      <div className="notice__actions">
        <Link to="/" className="button">
          Back to documents
        </Link>
      </div>
    </section>
  );
}
