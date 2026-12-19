import {
  cleanPresenceName,
  MAX_PRESENCE_NAME,
  PRESENCE_SLOTS,
  type PresencePeer,
  type PresenceSlot,
} from '@mergeline/editor';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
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

type Panel = 'people' | 'you';

/**
 * Faces of the people in a document for the doc toolbar: collaborators first, then this browser
 * ("you"). The collaborators' faces open a list with everyone's full name (for keyboard and touch,
 * where tooltips do not show); "you" opens a small form to change the name and colour others see.
 */
export function PresenceFaces({ peers, self, onChange, max = MAX_FACES }: PresenceFacesProps) {
  const [open, setOpen] = useState<Panel | null>(null);
  const peopleId = useId();
  const youId = useId();
  const peopleButton = useRef<HTMLButtonElement>(null);
  const youButton = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const { visible, hidden } = splitFaces(peers, Math.max(1, max - 1));
  const others = peers.length;
  const groupLabel =
    others === 0
      ? 'Only you in this document'
      : `${others} ${others === 1 ? 'other person' : 'other people'} in this document`;
  const names = peers.map((peer) => peer.name);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(null);
    };
    document.addEventListener('pointerdown', onPointer);
    return () => document.removeEventListener('pointerdown', onPointer);
  }, [open]);

  // The list closes when the last collaborator leaves (its button is gone).
  if (others === 0 && open === 'people') setOpen(null);

  const close = () => {
    const button = open === 'people' ? peopleButton : youButton;
    setOpen(null);
    button.current?.focus();
  };
  const toggle = (panel: Panel) => setOpen((current) => (current === panel ? null : panel));

  return (
    <div
      className="presence"
      ref={root}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && open === 'people') {
          event.stopPropagation();
          close();
        }
      }}
    >
      <span className="ml-faces presence__faces" role="group" aria-label={groupLabel}>
        {others > 0 && (
          <button
            ref={peopleButton}
            type="button"
            className="presence__people"
            aria-label={`Show who is in this document: ${names.join(', ')}`}
            aria-expanded={open === 'people'}
            aria-controls={open === 'people' ? peopleId : undefined}
            onClick={() => toggle('people')}
          >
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
          </button>
        )}
        <button
          ref={youButton}
          type="button"
          className="presence__you"
          aria-label={`You: ${self.name}. Change your name or colour`}
          aria-expanded={open === 'you'}
          aria-controls={open === 'you' ? youId : undefined}
          title={`${self.name} (you)`}
          onClick={() => toggle('you')}
        >
          <span className={cx('ml-client', clientClass(self.slot))} aria-hidden="true">
            {initialOf(self.name)}
          </span>
        </button>
      </span>
      {open === 'people' && <PeopleList id={peopleId} peers={peers} self={self} />}
      {open === 'you' && (
        <IdentityPanel id={youId} self={self} onChange={onChange} onClose={close} />
      )}
    </div>
  );
}

/** Everyone in the document by full name, collaborators first. */
function PeopleList({
  id,
  peers,
  self,
}: {
  readonly id: string;
  readonly peers: readonly PresencePeer[];
  readonly self: Identity;
}) {
  return (
    <div id={id} className="presence__panel" role="region" aria-label="People in this document">
      <ul className="presence__list">
        {peers.map((peer) => (
          <li key={peer.clientId} className="presence__person">
            <ClientChip slot={peer.slot} letter={initialOf(peer.name)} size="sm" />
            <span className="presence__name">{peer.name}</span>
            {peer.editing && <span className="presence__note">editing</span>}
          </li>
        ))}
        <li className="presence__person">
          <ClientChip slot={self.slot} letter={initialOf(self.name)} size="sm" />
          <span className="presence__name">{self.name}</span>
          <span className="presence__note">you</span>
        </li>
      </ul>
    </div>
  );
}

/**
 * Name and colour form. A colour applies at once; a name applies when it is committed (Enter,
 * leaving the field, or closing the form) and Escape discards it, so collaborators never see a
 * half-typed name.
 */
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
  const [edited, setEdited] = useState(false);
  // Until the user types, the field follows a rename made elsewhere (another tab), so leaving it
  // never sends back the name it showed when the form opened.
  if (!edited && draft !== self.name) setDraft(self.name);
  const inputId = useId();
  const hintId = useId();
  const input = useRef<HTMLInputElement>(null);
  // Read by the commit that runs when the form closes, after the last render.
  const latest = useRef({
    draft: self.name,
    edited: false,
    self,
    onChange,
    discarded: false,
    sent: self.name,
  });
  useLayoutEffect(() => {
    Object.assign(latest.current, { draft, edited, self, onChange });
  });

  const commit = useCallback(() => {
    const { draft: name, edited: typed, self: current, onChange: change } = latest.current;
    const { discarded, sent } = latest.current;
    if (discarded || !typed || name === current.name || name === sent) return;
    if (!cleanPresenceName(name)) return;
    latest.current.sent = name;
    change({ name });
  }, []);

  useEffect(() => {
    input.current?.select();
    // Closing by any other way than Escape (clicking outside, the face button) keeps the name.
    return commit;
  }, [commit]);

  return (
    <div
      id={id}
      className="presence__panel"
      role="dialog"
      aria-label="How others see you"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          latest.current.discarded = true;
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
            setEdited(true);
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return;
            // Otherwise the key would go on to press the face button that gets the focus back.
            event.preventDefault();
            commit();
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
        Others see this on every document you open in this browser.
      </p>
    </div>
  );
}
