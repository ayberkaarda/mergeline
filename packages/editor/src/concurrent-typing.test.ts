// @vitest-environment jsdom
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';

const FIELD = 'content';
const editors: Editor[] = [];

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  document.body.innerHTML = '';
});

/** One replica: an editor on its own document, with the updates it has not sent yet. */
function replica(clientID: number) {
  const ydoc = new Y.Doc();
  ydoc.clientID = clientID;
  const element = document.createElement('div');
  document.body.append(element);
  const editor = new Editor({
    element,
    extensions: [
      StarterKit.configure({ undoRedo: false, trailingNode: false }),
      Collaboration.configure({ document: ydoc, field: FIELD }),
    ],
  });
  editors.push(editor);
  const outbox: Uint8Array[] = [];
  ydoc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== 'remote') outbox.push(update);
  });
  /** Types at the caret, one character per transaction, as a keyboard does. */
  const type = (text: string) => {
    for (const character of text) editor.view.dispatch(editor.state.tr.insertText(character));
  };
  const toEnd = () => editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  const text = () => editor.state.doc.textContent;
  return { ydoc, editor, outbox, type, toEnd, text };
}

type Replica = ReturnType<typeof replica>;

/** Delivers everything `from` has sent so far, in order, as the relay does. */
function deliver(from: Replica, to: Replica) {
  for (const update of from.outbox.splice(0)) Y.applyUpdate(to.ydoc, update, 'remote');
}

describe('Concurrent typing at one point', () => {
  it('keeps the caret after the local text when remote text lands exactly at it', () => {
    const bob = replica(2);
    const alice = replica(1);
    bob.type('B');
    deliver(bob, alice);
    alice.toEnd();
    alice.type('Alice');
    // Bob has typed nothing since his "B", so Alice's text is not concurrent with anything.
    deliver(alice, bob);
    expect(bob.text()).toBe('BAlice');
    expect(bob.editor.state.selection.empty).toBe(true);
    expect(bob.editor.state.selection.from).toBe(2);
    bob.type('ob');
    deliver(bob, alice);
    expect(bob.text()).toBe('BobAlice');
    expect(alice.text()).toBe('BobAlice');
  });

  // Alice moves to the end after Bob's first letter arrived, then both keep typing without seeing
  // each other: both runs start right after "B". The CRDT keeps each run whole and orders the two
  // by client id, so Bob's run can end up split from its own first letter. This is the correct
  // merge, not a caret error: a test must not let one side see the other's first letter before
  // both start typing concurrently.
  it.each([
    { alice: 1, bob: 2, merged: 'BAlice was here. ob too. ' },
    { alice: 2, bob: 1, merged: 'Bob too. Alice was here. ' },
  ])('orders runs that start at the same point by client id ($alice, $bob)', (ids) => {
    const alice = replica(ids.alice);
    const bob = replica(ids.bob);
    bob.type('B');
    deliver(bob, alice);
    alice.toEnd();
    alice.type('Alice was here. ');
    bob.type('ob too. ');
    deliver(alice, bob);
    deliver(bob, alice);
    expect(alice.text()).toBe(ids.merged);
    expect(bob.text()).toBe(ids.merged);
  });

  it('keeps both runs whole when neither side has seen the other before typing', () => {
    for (const ids of [
      [1, 2],
      [2, 1],
    ] as const) {
      const alice = replica(ids[0]);
      const bob = replica(ids[1]);
      alice.toEnd();
      bob.toEnd();
      alice.type('Alice was here. ');
      bob.type('Bob too. ');
      deliver(alice, bob);
      deliver(bob, alice);
      expect(alice.text()).toBe(bob.text());
      expect(alice.text()).toContain('Alice was here. ');
      expect(alice.text()).toContain('Bob too. ');
      for (const editor of editors.splice(0)) editor.destroy();
    }
  });
});
