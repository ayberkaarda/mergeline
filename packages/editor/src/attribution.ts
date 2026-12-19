import { Extension } from '@tiptap/core';
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { relativePositionToAbsolutePosition, ySyncPluginKey } from '@tiptap/y-tiptap';
import * as Y from 'yjs';

/** A run of visible characters inside one `Y.XmlText`, all written by one client. */
export interface TextRun {
  readonly text: Y.XmlText;
  /** Character offset inside `text`. */
  readonly index: number;
  readonly length: number;
  readonly client: number;
}

/**
 * Visible text inserted after `since`: characters whose clock is at or past the client's entry
 * in `since` (a state vector). Adjacent characters of one client form one run.
 */
export function textRunsSince(
  fragment: Y.XmlFragment,
  since: ReadonlyMap<number, number>,
): TextRun[] {
  const runs: TextRun[] = [];
  const visit = (type: Y.XmlFragment | Y.XmlElement) => {
    for (const child of type.toArray()) {
      if (child instanceof Y.XmlText) collect(child, since, runs);
      else if (child instanceof Y.XmlElement) visit(child);
    }
  };
  visit(fragment);
  return runs;
}

function collect(text: Y.XmlText, since: ReadonlyMap<number, number>, runs: TextRun[]): void {
  let index = 0;
  for (let item = text._start; item !== null; item = item.right) {
    if (item.deleted || !item.countable) continue;
    const { client, clock } = item.id;
    const from = Math.max(0, (since.get(client) ?? 0) - clock);
    if (from < item.length) {
      const last = runs.at(-1);
      const start = index + from;
      const length = item.length - from;
      if (
        last &&
        last.text === text &&
        last.client === client &&
        last.index + last.length === start
      ) {
        runs[runs.length - 1] = { ...last, length: last.length + length };
      } else {
        runs.push({ text, index: start, length, client });
      }
    }
    index += item.length;
  }
}

export interface AttributionOptions {
  /** The shared fragment the editor is bound to. */
  readonly fragment: Y.XmlFragment | null;
  /** Text inserted after this state vector is marked. Read on every recomputation. */
  readonly since: () => ReadonlyMap<number, number>;
  /** Class for text written by a client; `undefined` leaves it unmarked. */
  readonly classFor: (client: number) => string | undefined;
}

const attributionKey = new PluginKey<DecorationSet>('attribution');

function decorate(state: EditorState, options: AttributionOptions): DecorationSet {
  const fragment = options.fragment;
  const binding = ySyncPluginKey.getState(state)?.binding;
  if (!fragment?.doc || !binding) return DecorationSet.empty;
  const size = state.doc.content.size;
  const starts = new Map<Y.XmlText, number | null>();
  const decorations: Decoration[] = [];
  for (const run of textRunsSince(fragment, options.since())) {
    const className = options.classFor(run.client);
    if (!className) continue;
    let start = starts.get(run.text);
    if (start === undefined) {
      const position = Y.createRelativePositionFromTypeIndex(run.text, 0);
      start = relativePositionToAbsolutePosition(fragment.doc, fragment, position, binding.mapping);
      starts.set(run.text, start);
    }
    if (start === null) continue;
    const from = start + run.index;
    const to = Math.min(from + run.length, size);
    if (from < to) decorations.push(Decoration.inline(from, to, { class: className }));
  }
  return DecorationSet.create(state.doc, decorations);
}

/**
 * Marks text written since a given state vector in the colour of the client that wrote it.
 * Decorations are recomputed whenever the shared document changes, so text that arrives from
 * other replicas is marked as soon as it is merged.
 */
export const Attribution = Extension.create<AttributionOptions>({
  name: 'attribution',

  addOptions() {
    return { fragment: null, since: () => new Map(), classFor: () => undefined };
  },

  addProseMirrorPlugins() {
    const options = this.options;
    return [
      new Plugin<DecorationSet>({
        key: attributionKey,
        state: {
          init: (_, state) => decorate(state, options),
          apply: (tr, set, _, state) =>
            tr.getMeta(attributionKey) || tr.getMeta(ySyncPluginKey)
              ? decorate(state, options)
              : set.map(tr.mapping, tr.doc),
        },
        props: {
          decorations: (state) => attributionKey.getState(state),
        },
        view: (view) => {
          const doc = options.fragment?.doc;
          let scheduled = false;
          let destroyed = false;
          // Local edits reach the Yjs document after ProseMirror has applied them; refresh once
          // they have, so the run under the caret grows with the typing.
          const refresh = (transaction: Y.Transaction) => {
            // The binding opens a transaction on every view update; only real changes count.
            if (transaction.changed.size === 0 && transaction.deleteSet.clients.size === 0) return;
            if (scheduled || destroyed) return;
            scheduled = true;
            queueMicrotask(() => {
              scheduled = false;
              if (!destroyed && !view.isDestroyed) {
                view.dispatch(view.state.tr.setMeta(attributionKey, true));
              }
            });
          };
          doc?.on('afterTransaction', refresh);
          return {
            destroy: () => {
              destroyed = true;
              doc?.off('afterTransaction', refresh);
            },
          };
        },
      }),
    ];
  },
});
