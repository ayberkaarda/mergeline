// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { DocumentEditor } from './DocumentEditor';
import { MemoryDocument } from './memoryDocument';

// React only flushes effects inside act() when it is told it runs in a test.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Renders an autofocusing editor next to a title field, holding back timers and frames. */
function renderEditor() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const frames: FrameRequestCallback[] = [];
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.push(callback);
    return frames.length;
  });
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  const doc = new MemoryDocument('doc', new Y.Doc());
  act(() =>
    root!.render(
      <>
        <input aria-label="Title" />
        <DocumentEditor document={doc} autoFocus />
      </>,
    ),
  );
  const editorFocused = () =>
    focus.mock.contexts.some(
      (element) => element instanceof HTMLElement && element.classList.contains('ProseMirror'),
    );
  // Whatever the editor deferred (timers, then frames they request) runs now.
  const runFrames = () =>
    act(() => {
      for (let round = 0; round < 3; round++) {
        vi.runOnlyPendingTimers();
        frames.splice(0).forEach((frame) => frame(0));
      }
    });
  return { title: host.querySelector('input')!, editorFocused, runFrames };
}

it('focuses the editor once it is mounted when nothing else has the focus', () => {
  const { editorFocused, runFrames } = renderEditor();
  expect(editorFocused()).toBe(false);
  runFrames();
  expect(editorFocused()).toBe(true);
});

it('leaves the focus in a field the user focused after the editor rendered', () => {
  const { title, editorFocused, runFrames } = renderEditor();
  // The title gets the focus between the render and the editor's deferred focus.
  title.focus();
  runFrames();
  expect(document.activeElement).toBe(title);
  expect(editorFocused()).toBe(false);
});
