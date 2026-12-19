import { Extension } from '@tiptap/core';
import type { DecorationAttrs } from '@tiptap/pm/view';
import { yCursorPlugin } from '@tiptap/y-tiptap';
import type { Awareness } from 'y-protocols/awareness';

/** The `user` field of a collaborator's awareness state. */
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
    const { awareness, cursor, selection } = this.options;
    if (!awareness) return [];
    return [
      yCursorPlugin(awareness, {
        ...(cursor ? { cursorBuilder: cursor } : {}),
        ...(selection ? { selectionBuilder: selection } : {}),
      }),
    ];
  },
});
