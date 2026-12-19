// @vitest-environment jsdom
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { Presence, PRESENCE_COLORS, presenceCaret, presenceSelection } from './presence';

const FIELD = 'content';
const editors: Editor[] = [];
const awarenesses: Awareness[] = [];

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  for (const awareness of awarenesses.splice(0)) awareness.destroy();
  document.body.innerHTML = '';
});

function setup() {
  const ydoc = new Y.Doc();
  const awareness = new Awareness(ydoc);
  awarenesses.push(awareness);
  const element = document.createElement('div');
  document.body.append(element);
  const editor = new Editor({
    element,
    extensions: [
      StarterKit.configure({ undoRedo: false, trailingNode: false }),
      Collaboration.configure({ document: ydoc, field: FIELD }),
      Presence.configure({ awareness }),
    ],
  });
  editors.push(editor);
  editor.commands.setContent('<p>Hello world</p>');
  const text = ydoc.getXmlFragment(FIELD).get(0) as Y.XmlElement;
  const position = (index: number) =>
    Y.relativePositionToJSON(
      Y.createRelativePositionFromTypeIndex(text.get(0) as Y.XmlText, index),
    );
  return { ydoc, awareness, editor, element, position };
}

/** A collaborator's state arriving through the relay. */
function receive(awareness: Awareness, clientID: number, state: unknown) {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  const remote = new Awareness(doc);
  awarenesses.push(remote);
  remote.setLocalState(state as Record<string, unknown>);
  applyAwarenessUpdate(awareness, encodeAwarenessUpdate(remote, [clientID]), 'relay');
}

const user = (name: string) => ({ name, color: PRESENCE_COLORS.b });

/** The cursor plugin applies awareness changes on the next task. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('Presence in an editor', () => {
  it('skips malformed remote cursors instead of failing to render', async () => {
    const { awareness, element, position } = setup();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const bad = [
      { anchor: null, head: null },
      { anchor: 5, head: 5 },
      { anchor: { item: { client: 'x', clock: 'y' } }, head: position(1) },
      { anchor: { tname: 'not-a-root' }, head: { tname: 'not-a-root' } },
      { anchor: {}, head: {} },
      'cursor',
    ];
    expect(() => {
      bad.forEach((cursor, i) => receive(awareness, 100 + i, { user: user(`Bad ${i}`), cursor }));
      receive(awareness, 200, {
        user: user('Mira'),
        cursor: { anchor: position(2), head: position(5) },
      });
    }).not.toThrow();
    await settle();
    const carets = element.querySelectorAll('.presence-caret');
    expect(carets).toHaveLength(1);
    expect(carets[0]?.textContent).toBe('Mira');
    // Resolving 'not-a-root' must not have created a root type.
    expect([...awareness.doc.share.keys()]).toEqual([FIELD]);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('draws defaults from validated values without inline styles', async () => {
    const { awareness, element, position } = setup();
    receive(awareness, 201, {
      user: { name: 'Ev\u202Eil<b>', color: 'red; background: url(x)' },
      cursor: { anchor: position(1), head: position(4) },
    });
    await settle();
    const caret = element.querySelector<HTMLElement>('.presence-caret');
    expect(caret?.getAttribute('style')).toBeNull();
    expect(caret?.innerHTML).not.toContain('<b>');
    expect(caret?.textContent).toBe('Evil<b>');
    expect(['a', 'b', 'c', 'd']).toContain(caret?.getAttribute('data-presence-slot'));
    const selection = element.querySelector<HTMLElement>('.presence-selection');
    expect(selection?.getAttribute('style')).toBeNull();
    expect(element.querySelectorAll('[style]')).toHaveLength(0);
  });

  it('builds defaults that ignore a colour from outside the palette', () => {
    const caret = presenceCaret({ name: 'Ada', color: 'url(javascript:1)' }, 6);
    expect(caret.getAttribute('style')).toBeNull();
    expect(caret.getAttribute('data-presence-slot')).toBe('c');
    expect(presenceSelection({ name: 'Ada', color: PRESENCE_COLORS.d }, 6)).toEqual({
      class: 'presence-selection',
      'data-presence-slot': 'd',
    });
  });

  it('publishes only the cursor, and no selection history once the editor is left', async () => {
    const { awareness, editor } = setup();
    awareness.setLocalStateField('user', user('Ada'));
    // jsdom only focuses elements with a tab index.
    editor.view.dom.setAttribute('tabindex', '0');
    editor.view.dom.focus();
    editor.commands.setTextSelection(3);
    await settle();
    expect(editor.view.hasFocus()).toBe(true);
    editor.view.dom.dispatchEvent(new FocusEvent('focusin'));
    const focused = awareness.getLocalState();
    expect(focused?.cursor).toEqual(
      expect.objectContaining({ anchor: expect.any(Object), head: expect.any(Object) }),
    );
    expect(focused).not.toHaveProperty('lastSelection');

    (document.activeElement as HTMLElement | null)?.blur();
    editor.view.dom.dispatchEvent(new FocusEvent('focusout'));
    await settle();
    const left = awareness.getLocalState();
    expect(left?.cursor ?? null).toBeNull();
    expect(left).not.toHaveProperty('lastSelection');
    expect(Object.keys(left ?? {}).sort()).toEqual(['cursor', 'user']);
  });
});
