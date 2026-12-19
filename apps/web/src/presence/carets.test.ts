// @vitest-environment jsdom
import { Awareness, presenceUser } from '@mergeline/editor';
import { applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { CARET_IDLE_MS, CaretRenderer } from './carets';

function awarenessFor(clientID: number) {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  return new Awareness(doc);
}

const relay = (from: Awareness, to: Awareness) =>
  applyAwarenessUpdate(to, encodeAwarenessUpdate(from, [from.clientID]), 'relay');

const flagName = (caret: HTMLElement) =>
  caret.querySelector('.ml-caret__flag')?.getAttribute('data-name');

const cursor = (n: number) => ({ anchor: { n }, head: { n } });

let local: Awareness;
let mira: Awareness;
let renderer: CaretRenderer;
let detach: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  local = awarenessFor(1);
  mira = awarenessFor(2);
  renderer = new CaretRenderer(local);
  detach = renderer.attach();
});

afterEach(() => {
  detach();
  local.destroy();
  mira.destroy();
  vi.useRealTimers();
});

const build = (clientId: number) =>
  renderer.options.cursor!({ name: 'ignored', color: 'ignored' }, clientId);

describe('CaretRenderer', () => {
  it('draws a caret from the validated state, hidden from assistive technology', () => {
    mira.setLocalState({ user: presenceUser({ name: 'Mira', slot: 'b' }), cursor: cursor(1) });
    relay(mira, local);
    const caret = build(2);
    expect(caret.getAttribute('aria-hidden')).toBe('true');
    expect(caret.classList.contains('ml-c-b')).toBe(true);
    expect(caret.textContent).toBe('');
    expect(flagName(caret)).toBe('Mira');
    expect(renderer.options.selection!({ name: '', color: '' }, 2)).toEqual({
      class: 'ml-sel ml-c-b',
    });
  });

  it('renders a hostile name as text and an unknown colour as a palette slot', () => {
    mira.setLocalState({
      user: { name: '<img src=x onerror=alert(1)>', color: 'red;background:url(x)' },
      cursor: cursor(1),
    });
    relay(mira, local);
    const caret = build(2);
    expect(caret.querySelector('img')).toBeNull();
    expect(flagName(caret)).toBe('<img src=x onerror=alert(1)>');
    expect(caret.getAttribute('style')).toBeNull();
    expect(caret.className).toMatch(/^ml-caret ml-c-[abcd]$/);
  });

  it('fades the name flag after the caret stops moving and shows it when it moves again', () => {
    mira.setLocalState({ user: presenceUser({ name: 'Mira', slot: 'b' }), cursor: cursor(1) });
    relay(mira, local);
    const caret = build(2);
    expect(caret.classList.contains('ml-caret--idle')).toBe(false);

    vi.advanceTimersByTime(CARET_IDLE_MS);
    expect(caret.classList.contains('ml-caret--idle')).toBe(true);

    // A state renewal without movement keeps it idle.
    mira.setLocalState({ ...mira.getLocalState() });
    relay(mira, local);
    expect(caret.classList.contains('ml-caret--idle')).toBe(true);

    mira.setLocalStateField('cursor', cursor(2));
    relay(mira, local);
    expect(caret.classList.contains('ml-caret--idle')).toBe(false);
    expect(renderer.isActive(2)).toBe(true);
  });

  it('updates a caret in place when the collaborator renames', () => {
    mira.setLocalState({ user: presenceUser({ name: 'Mira', slot: 'b' }), cursor: cursor(1) });
    relay(mira, local);
    const caret = build(2);
    mira.setLocalStateField('user', presenceUser({ name: 'Mira K', slot: 'd' }));
    relay(mira, local);
    expect(flagName(caret)).toBe('Mira K');
    expect(caret.classList.contains('ml-c-d')).toBe(true);
  });

  it('hides carets of stale states and forgets removed ones', () => {
    mira.setLocalState({ user: presenceUser({ name: 'Mira', slot: 'b' }), cursor: cursor(1) });
    relay(mira, local);
    expect(renderer.options.show!(2)).toBe(true);
    const meta = local.meta.get(2)!;
    local.meta.set(2, { ...meta, lastUpdated: meta.lastUpdated - 60_000 });
    expect(renderer.options.show!(2)).toBe(false);

    mira.setLocalState(null);
    relay(mira, local);
    expect(local.getStates().has(2)).toBe(false);
    expect(renderer.isActive(2)).toBe(false);
  });
});
