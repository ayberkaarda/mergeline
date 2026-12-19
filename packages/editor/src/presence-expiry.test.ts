// @vitest-environment jsdom
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { Presence, PRESENCE_COLORS, PRESENCE_TIMEOUT_MS, watchFreshness } from './presence';

// Awareness reads the time through lib0: make it follow the simulated clock.
vi.mock('lib0/time', async (original) => ({
  ...(await original<typeof Time>()),
  getUnixTime: () => Date.now(),
}));
import type * as Time from 'lib0/time';

const cleanup: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const step of cleanup.splice(0)) step();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

function awarenessFor(clientID: number, doc = new Y.Doc()) {
  doc.clientID = clientID;
  const awareness = new Awareness(doc);
  cleanup.push(() => awareness.destroy());
  return awareness;
}

/**
 * Stops the awareness's own timeout check, as a throttled timer in a background tab would, so
 * only the presence code can notice that a state expired.
 */
function throttle(awareness: Awareness) {
  clearInterval(
    (awareness as unknown as { _checkInterval: ReturnType<typeof setInterval> })._checkInterval,
  );
}

/** Forwards `from`'s state, as the relay does for a change or a renewal. */
const relay = (from: Awareness, to: Awareness) =>
  applyAwarenessUpdate(to, encodeAwarenessUpdate(from, [from.clientID]), 'relay');

it('reports a state going stale at its timeout and coming back with a renewal', () => {
  const local = awarenessFor(1);
  throttle(local);
  const mira = awarenessFor(2);
  mira.setLocalStateField('user', { name: 'Mira', color: PRESENCE_COLORS.b });
  const first = encodeAwarenessUpdate(mira, [2]);
  applyAwarenessUpdate(local, first, 'relay');
  const listener = vi.fn();
  cleanup.push(watchFreshness(local, listener));

  // Mira's renewals stop reaching this client.
  vi.advanceTimersByTime(PRESENCE_TIMEOUT_MS - 1);
  expect(listener).not.toHaveBeenCalled();
  vi.advanceTimersByTime(2);
  expect(listener).toHaveBeenCalledTimes(1);

  // A replay of the old message is no renewal.
  applyAwarenessUpdate(local, first, 'relay');
  expect(listener).toHaveBeenCalledTimes(1);
  // An unchanged renewal (same state, newer clock) makes the state fresh again.
  mira.setLocalState(mira.getLocalState());
  relay(mira, local);
  expect(listener).toHaveBeenCalledTimes(2);
  // A renewal of a state that is still fresh changes nothing.
  mira.setLocalState(mira.getLocalState());
  relay(mira, local);
  expect(listener).toHaveBeenCalledTimes(2);
});

it('removes a caret when its state expires and restores it on an unchanged renewal', () => {
  const ydoc = new Y.Doc();
  const local = awarenessFor(1, ydoc);
  throttle(local);
  const element = document.createElement('div');
  document.body.append(element);
  const editor = new Editor({
    element,
    extensions: [
      StarterKit.configure({ undoRedo: false, trailingNode: false }),
      Collaboration.configure({ document: ydoc, field: 'content' }),
      Presence.configure({ awareness: local }),
    ],
  });
  cleanup.push(() => editor.destroy());
  editor.commands.setContent('<p>Hello world</p>');
  const paragraph = ydoc.getXmlFragment('content').get(0) as Y.XmlElement;
  const at = Y.relativePositionToJSON(
    Y.createRelativePositionFromTypeIndex(paragraph.get(0) as Y.XmlText, 3),
  );

  const mira = awarenessFor(2);
  mira.setLocalState({
    user: { name: 'Mira', color: PRESENCE_COLORS.b },
    cursor: { anchor: at, head: at },
  });
  relay(mira, local);
  const carets = () => element.querySelectorAll('.presence-caret').length;
  vi.advanceTimersByTime(10);
  expect(carets()).toBe(1);

  // No awareness event at all: the caret goes when the state expires.
  vi.advanceTimersByTime(PRESENCE_TIMEOUT_MS - 20);
  expect(carets()).toBe(1);
  vi.advanceTimersByTime(20);
  expect(carets()).toBe(0);

  // The same state again, only its clock is newer: the caret is back right away.
  mira.setLocalState(mira.getLocalState());
  relay(mira, local);
  vi.advanceTimersByTime(10);
  expect(carets()).toBe(1);
});
