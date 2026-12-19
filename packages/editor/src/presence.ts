import { Extension } from '@tiptap/core';
import type { DecorationAttrs } from '@tiptap/pm/view';
import { yCursorPlugin } from '@tiptap/y-tiptap';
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
  /** Builds the caret (with its name flag) drawn at a collaborator's cursor. */
  readonly cursor?: (user: PresenceUser, clientId: number) => HTMLElement;
  /** Attributes for the text a collaborator has selected. */
  readonly selection?: (user: PresenceUser, clientId: number) => DecorationAttrs;
  /** Which remote states get a caret; by default every state except this editor's own. */
  readonly show?: (clientId: number) => boolean;
}

/**
 * Shows other collaborators' carets and selections, and publishes the local selection through
 * awareness while the editor has focus. Each collaborator sets its awareness `user` field.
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
      yCursorPlugin(awareness, {
        ...(cursor ? { cursorBuilder: cursor } : {}),
        ...(selection ? { selectionBuilder: selection } : {}),
        awarenessStateFilter: (own, clientId) => own !== clientId && (show?.(clientId) ?? true),
      }),
    ];
  },
});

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

// Control characters, bidirectional overrides and isolates, zero-width and line separators:
// they could hide or reorder the text around a name, or break the one-line label.
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;

/**
 * Cleans a display name: unsafe characters removed, whitespace collapsed, cut to
 * {@link MAX_PRESENCE_NAME} code points. Returns an empty string when nothing is left.
 */
export function cleanPresenceName(value: unknown): string {
  if (typeof value !== 'string') return '';
  const text = value
    .slice(0, MAX_PRESENCE_NAME * 8)
    .replace(/\s+/g, ' ')
    .replace(UNSAFE_CHARS, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  return Array.from(text).slice(0, MAX_PRESENCE_NAME).join('').trim();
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
  const cursor = record.cursor;
  const editing = isRecord(cursor) && cursor.anchor != null && cursor.head != null;
  return { clientId, name, slot, editing };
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
