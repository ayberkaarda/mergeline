import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import type { DecorationAttrs } from '@tiptap/pm/view';
import { setMeta, yCursorPlugin, yCursorPluginKey } from '@tiptap/y-tiptap';
import { Awareness } from 'y-protocols/awareness';

export { Awareness };

/** The `user` field of a collaborator's awareness state, as it arrives (not yet validated). */
export interface PresenceUser {
  readonly name: string;
  readonly color: string;
  readonly [key: string]: unknown;
}

export interface PresenceOptions {
  readonly awareness: Awareness | null;
  /**
   * Builds the caret (with its name flag) drawn at a collaborator's cursor. `user` is the raw
   * remote value: build from {@link readPresence} instead. Defaults to {@link presenceCaret}.
   */
  readonly cursor?: (user: PresenceUser, clientId: number) => HTMLElement;
  /**
   * Attributes for the text a collaborator has selected. `user` is the raw remote value.
   * Defaults to {@link presenceSelection}.
   */
  readonly selection?: (user: PresenceUser, clientId: number) => DecorationAttrs;
  /**
   * Which remote states get a caret. Stale states (not renewed for {@link PRESENCE_TIMEOUT_MS})
   * and this editor's own never do.
   */
  readonly show?: (clientId: number) => boolean;
}

/**
 * Shows other collaborators' carets and selections, and publishes the local cursor through
 * awareness while the editor has focus. Each collaborator sets its awareness `user` field.
 *
 * Remote cursors are validated before the cursor plugin reads them, and the default builders
 * use only validated values (a cleaned name as text, a palette slot as an attribute), never the
 * received colour as inline CSS.
 */
export const Presence = Extension.create<PresenceOptions>({
  name: 'presence',

  addOptions() {
    return { awareness: null };
  },

  addProseMirrorPlugins() {
    const { awareness, cursor, selection, show } = this.options;
    if (!awareness) return [];
    return [
      yCursorPlugin(cursorOnly(awareness), {
        cursorBuilder: cursor ?? presenceCaret,
        selectionBuilder: selection ?? presenceSelection,
        awarenessStateFilter: (own, clientId, state) =>
          own !== clientId &&
          !isStale(awareness, clientId) &&
          hasValidCursor(state, awareness.doc) &&
          (show?.(clientId) ?? true),
      }),
      // The cursor plugin redraws on awareness changes only. A state going stale changes
      // nothing, and a renewal only bumps a clock: redraw on both, so a caret disappears when its
      // state expires and comes back as soon as the state is renewed.
      new Plugin({
        view: (view) => ({
          destroy: watchFreshness(awareness, () => {
            if (!view.isDestroyed) setMeta(view, yCursorPluginKey, { awarenessUpdated: true });
          }),
        }),
      }),
    ];
  },
});

/**
 * The awareness as the cursor plugin sees it: without `setLocalState`, y-tiptap publishes only
 * the `cursor` field (cleared on blur) and not its `lastSelection` record, which would keep
 * broadcasting the last selection, whether the editor had focus and when, after the user left.
 */
function cursorOnly(awareness: Awareness): Awareness {
  const view = {
    doc: awareness.doc,
    get clientID() {
      return awareness.clientID;
    },
    getStates: () => awareness.getStates(),
    getLocalState: () => awareness.getLocalState(),
    setLocalStateField: (field: string, value: unknown) =>
      awareness.setLocalStateField(field, value),
    on: (name: string, listener: (...args: unknown[]) => void) => awareness.on(name, listener),
    off: (name: string, listener: (...args: unknown[]) => void) => awareness.off(name, listener),
  };
  return view as unknown as Awareness;
}

/** Default caret: a cleaned name as text and the colour slot as `data-presence-slot`. */
export function presenceCaret(user: PresenceUser, clientId: number): HTMLElement {
  const peer = readPresence(clientId, { user });
  const caret = document.createElement('span');
  caret.className = 'presence-caret';
  caret.setAttribute('aria-hidden', 'true');
  caret.setAttribute('data-presence-slot', peer.slot);
  const label = document.createElement('span');
  label.className = 'presence-caret__label';
  label.textContent = peer.name;
  caret.append(label);
  return caret;
}

/** Default selection: a class and the colour slot, no inline style. */
export function presenceSelection(user: PresenceUser, clientId: number): DecorationAttrs {
  return {
    class: 'presence-selection',
    'data-presence-slot': readPresence(clientId, { user }).slot,
  };
}

const isId = (value: unknown): boolean =>
  isRecord(value) &&
  Number.isSafeInteger(value.client) &&
  Number.isSafeInteger(value.clock) &&
  (value.client as number) >= 0 &&
  (value.clock as number) >= 0;

const absent = (value: unknown) => value === undefined || value === null;

/**
 * Whether a value is a Yjs relative position as JSON that resolving cannot throw on: an item id,
 * a type id or a root type name (of a type the document already has, so resolving never creates
 * one), and an integer association.
 */
export function isRelativePosition(value: unknown, doc?: { share: Map<string, unknown> }): boolean {
  if (!isRecord(value)) return false;
  const { item, type, tname, assoc } = value;
  if (!absent(assoc) && !Number.isSafeInteger(assoc)) return false;
  if (!absent(item) && !isId(item)) return false;
  if (!absent(type) && !isId(type)) return false;
  if (
    !absent(tname) &&
    (typeof tname !== 'string' || (doc !== undefined && !doc.share.has(tname)))
  ) {
    return false;
  }
  return !absent(item) || !absent(type) || !absent(tname);
}

/** Whether an awareness state carries a cursor that can be drawn safely. */
export function hasValidCursor(state: unknown, doc?: { share: Map<string, unknown> }): boolean {
  if (!isRecord(state) || !isRecord(state.cursor)) return false;
  return isRelativePosition(state.cursor.anchor, doc) && isRelativePosition(state.cursor.head, doc);
}

/** Colour slot of a collaborator; the app maps it to its replica palette. */
export type PresenceSlot = 'a' | 'b' | 'c' | 'd';

export const PRESENCE_SLOTS: readonly PresenceSlot[] = ['a', 'b', 'c', 'd'];

/**
 * Colours sent over awareness, one per slot (the dark theme's replica palette). Receivers only
 * ever map a colour back to a slot; the string itself never reaches HTML or CSS.
 */
export const PRESENCE_COLORS: Readonly<Record<PresenceSlot, string>> = {
  a: '#6ea8ff',
  b: '#f283b4',
  c: '#a993f5',
  d: '#56cfe0',
};

/** The light theme's values for the same slots, accepted on receive. */
const LIGHT_COLORS: Readonly<Record<PresenceSlot, string>> = {
  a: '#2160c4',
  b: '#b13069',
  c: '#6549cc',
  d: '#07707e',
};

/** Longest display name, in code points. Longer names are cut on receive. */
export const MAX_PRESENCE_NAME = 32;

/** A state not renewed for this long belongs to a peer that went away without saying so. */
export const PRESENCE_TIMEOUT_MS = 30_000;

export function isPresenceSlot(value: unknown): value is PresenceSlot {
  return value === 'a' || value === 'b' || value === 'c' || value === 'd';
}

/** Slot used for a peer whose colour is missing or not from the palette. */
export function slotForClient(clientId: number): PresenceSlot {
  const index = Math.abs(Math.trunc(clientId)) % PRESENCE_SLOTS.length;
  return PRESENCE_SLOTS[index] ?? 'a';
}

/** Maps a received colour to a slot: palette colours (either theme) only, otherwise `null`. */
export function slotForColor(color: unknown): PresenceSlot | null {
  if (typeof color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(color)) return null;
  const value = color.toLowerCase();
  for (const slot of PRESENCE_SLOTS) {
    if (PRESENCE_COLORS[slot] === value || LIGHT_COLORS[slot] === value) return slot;
  }
  return null;
}

// Characters a name may not contain: control and format characters (bidirectional marks and
// overrides, the Arabic letter mark, zero-width and invisible operators, tags), line and paragraph
// separators, lone surrogates, private use, every default-ignorable code point (what renders as
// nothing: fillers, variation selectors, the combining grapheme joiner) and the braille blank.
// They could hide or reorder the text around a name, make it look blank, or break the label.
const UNSAFE_CHARS =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/** Something a reader can see: not a space, mark or variation selector. */
const VISIBLE = /[^\s\p{M}\p{Z}]/u;

/**
 * Cleans a display name: unsafe characters removed, whitespace collapsed, runs of combining
 * marks shortened, cut to {@link MAX_PRESENCE_NAME} code points. Returns an empty string when
 * nothing visible is left.
 */
export function cleanPresenceName(value: unknown): string {
  if (typeof value !== 'string') return '';
  const text = value
    .slice(0, MAX_PRESENCE_NAME * 8)
    .replace(/\s+/gu, ' ')
    .replace(UNSAFE_CHARS, '')
    // Stacked marks would spill over the lines around the label.
    .replace(/(\p{M}{2})\p{M}+/gu, '$1')
    .replace(/ {2,}/g, ' ')
    .trim()
    // A name does not start with a mark that has nothing to sit on.
    .replace(/^\p{M}+/u, '');
  const name = Array.from(text).slice(0, MAX_PRESENCE_NAME).join('').trim();
  return VISIBLE.test(name) ? name : '';
}

/** Name shown for a peer that sent none (or nothing usable). */
export function fallbackName(clientId: number): string {
  return `Guest ${String(Math.abs(Math.trunc(clientId)) % 10_000).padStart(4, '0')}`;
}

/** A collaborator as the UI shows it, built only from validated values. */
export interface PresencePeer {
  readonly clientId: number;
  readonly name: string;
  readonly slot: PresenceSlot;
  /** Whether the peer currently has a caret in the document. */
  readonly editing: boolean;
}

/** Validates one awareness state. Every field is checked; nothing is passed through as is. */
export function readPresence(clientId: number, state: unknown): PresencePeer {
  const record = isRecord(state) ? state : {};
  const user = isRecord(record.user) ? record.user : {};
  const name = cleanPresenceName(user.name) || fallbackName(clientId);
  const slot = slotForColor(user.color) ?? slotForClient(clientId);
  return { clientId, name, slot, editing: hasValidCursor(record) };
}

/** The local user as it is sent: a cleaned name and a palette colour. */
export function presenceUser(identity: { name: string; slot: PresenceSlot }): {
  name: string;
  color: string;
} {
  return {
    name: cleanPresenceName(identity.name) || 'Guest',
    color: PRESENCE_COLORS[identity.slot],
  };
}

/** Whether a remote state has not been renewed within {@link PRESENCE_TIMEOUT_MS}. */
export function isStale(awareness: Awareness, clientId: number, now = Date.now()): boolean {
  const meta = awareness.meta.get(clientId);
  return !meta || now - meta.lastUpdated >= PRESENCE_TIMEOUT_MS;
}

/** Longest delay `setTimeout` accepts. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Remote states that are not stale at `now`. */
function freshIds(awareness: Awareness, now: number): Set<number> {
  const fresh = new Set<number>();
  for (const id of awareness.getStates().keys()) {
    if (id !== awareness.clientID && !isStale(awareness, id, now)) fresh.add(id);
  }
  return fresh;
}

/**
 * Calls `listener` whenever the set of fresh remote states changes: a state is added, removed,
 * renewed after it went stale, or reaches {@link PRESENCE_TIMEOUT_MS} without a renewal (checked
 * by a timer set for that moment). Returns a function that stops watching.
 */
export function watchFreshness(awareness: Awareness, listener: () => void): () => void {
  let fresh = freshIds(awareness, Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (now: number) => {
    clearTimeout(timer);
    timer = undefined;
    let soonest = Infinity;
    for (const id of fresh) {
      const meta = awareness.meta.get(id);
      if (meta) soonest = Math.min(soonest, meta.lastUpdated + PRESENCE_TIMEOUT_MS - now);
    }
    if (soonest === Infinity) return;
    timer = setTimeout(check, Math.min(Math.max(0, soonest) + 1, MAX_TIMER_MS));
  };
  const check = () => {
    const now = Date.now();
    const next = freshIds(awareness, now);
    const changed = next.size !== fresh.size || [...next].some((id) => !fresh.has(id));
    fresh = next;
    schedule(now);
    if (changed) listener();
  };
  awareness.on('update', check);
  schedule(Date.now());
  return () => {
    awareness.off('update', check);
    clearTimeout(timer);
  };
}

/**
 * Other collaborators present in a document, in order of arrival, without stale states. The
 * awareness timeout removes those too, but its timer can be throttled in a background tab.
 */
export function listPeers(awareness: Awareness, now = Date.now()): PresencePeer[] {
  const peers: PresencePeer[] = [];
  for (const [clientId, state] of awareness.getStates()) {
    if (clientId === awareness.clientID || isStale(awareness, clientId, now)) continue;
    peers.push(readPresence(clientId, state));
  }
  return peers;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
