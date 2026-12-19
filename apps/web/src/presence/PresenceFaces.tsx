import {
  MAX_PRESENCE_NAME,
  PRESENCE_SLOTS,
  type PresencePeer,
  type PresenceSlot,
} from '@mergeline/editor';
import { useEffect, useId, useRef, useState } from 'react';
import { ClientChip, clientClass, cx } from '../ui';
import type { Identity } from './identity';

/** Faces shown before the rest collapse into a "+N" counter (which takes the last place). */
export const MAX_FACES = 4;

const SLOT_NAMES: Record<PresenceSlot, string> = {
  a: 'Azure',
  b: 'Rose',
  c: 'Violet',
  d: 'Cyan',
};

/** Splits collaborators into the faces that fit and those counted in "+N". */
export function splitFaces<T>(
  people: readonly T[],
  max = MAX_FACES,
): { visible: readonly T[]; hidden: readonly T[] } {
  if (people.length <= max) return { visible: people, hidden: [] };
  const shown = Math.max(0, max - 1);
  return { visible: people.slice(0, shown), hidden: people.slice(shown) };
}

/** First letter of a name, whole even when it is outside the Basic Multilingual Plane. */
export const initialOf = (name: string) => (Array.from(name.trim())[0] ?? '?').toUpperCase();

export interface PresenceFacesProps {
  /** Other collaborators, as validated by `readPresence`. */
  readonly peers: readonly PresencePeer[];
  readonly self: Identity;
  readonly onChange: (change: { readonly name?: string; readonly slot?: PresenceSlot }) => void;
  readonly max?: number;
}

/**
 * Faces of the people in a document for the doc toolbar: collaborators first, then this browser
 * ("you"), which opens a small form to change the name and colour others see.
 */
export function PresenceFaces({ peers, self, onChange, max = MAX_FACES }: PresenceFacesProps) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const { visible, hidden } = splitFaces(peers, Math.max(1, max - 1));
  const others = peers.length;
  const groupLabel =
    others === 0
      ? 'Only you in this document'
      : `${others} ${others === 1 ? 'other person' : 'other people'} in this document`;

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    return () => document.removeEventListener('pointerdown', onPointer);
  }, [open]);

  const close = () => {
    setOpen(false);
    button.current?.focus();
  };

  return (
    <div className="presence" ref={root}>
      <span className="ml-faces presence__faces" role="group" aria-label={groupLabel}>
        {visible.map((peer) => (
          <ClientChip
            key={peer.clientId}
            slot={peer.slot}
            letter={initialOf(peer.name)}
            name={peer.name}
            className="presence__face"
          />
        ))}
        {hidden.length > 0 && (
          <span
            className="ml-client presence__more"
            role="img"
            aria-label={`${hidden.length} more: ${hidden.map((peer) => peer.name).join(', ')}`}
            title={hidden.map((peer) => peer.name).join('\n')}
          >
            +{hidden.length}
          </span>
        )}
        <button
          ref={button}
          type="button"
          className="presence__you"
          aria-label={`You: ${self.name}. Change your name or colour`}
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          title={`${self.name} (you)`}
          onClick={() => setOpen((value) => !value)}
        >
          <span className={cx('ml-client', clientClass(self.slot))} aria-hidden="true">
            {initialOf(self.name)}
          </span>
        </button>
      </span>
      {open && <IdentityPanel id={panelId} self={self} onChange={onChange} onClose={close} />}
    </div>
  );
}

function IdentityPanel({
  id,
  self,
  onChange,
  onClose,
}: {
  readonly id: string;
  readonly self: Identity;
  readonly onChange: PresenceFacesProps['onChange'];
  readonly onClose: () => void;
}) {
  const [draft, setDraft] = useState(self.name);
  const inputId = useId();
  const hintId = useId();
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    input.current?.select();
  }, []);

  return (
    <div
      id={id}
      className="presence__panel"
      role="dialog"
      aria-label="How others see you"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="ml-field">
        <label className="ml-field__label" htmlFor={inputId}>
          Your name
        </label>
        <input
          ref={input}
          id={inputId}
          className="ml-input"
          value={draft}
          maxLength={MAX_PRESENCE_NAME}
          autoComplete="nickname"
          spellCheck={false}
          aria-describedby={hintId}
          onChange={(event) => {
            setDraft(event.target.value);
            onChange({ name: event.target.value });
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            // Otherwise the key would go on to press the face button that gets the focus back.
            event.preventDefault();
            onClose();
          }}
        />
      </div>
      <fieldset className="presence__colors">
        <legend className="ml-field__label">Your colour</legend>
        {PRESENCE_SLOTS.map((slot) => (
          <label
            key={slot}
            className={cx('presence__color', clientClass(slot))}
            title={SLOT_NAMES[slot]}
          >
            <input
              type="radio"
              name={`${id}-colour`}
              value={slot}
              checked={slot === self.slot}
              aria-label={SLOT_NAMES[slot]}
              onChange={() => onChange({ slot })}
            />
            <span className="ml-client" aria-hidden="true">
              {initialOf(draft || self.name)}
            </span>
          </label>
        ))}
      </fieldset>
      <p id={hintId} className="presence__hint">
        Shown to others in this document. Kept in this browser.
      </p>
    </div>
  );
}
