import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { History } from './history';
import { HISTORY_LIMITS, parseHistory, serializeHistory } from './store';

/** A small valid recording: client 1 types "hi" into an empty document. */
function recording(): History {
  const doc = new Y.Doc();
  doc.clientID = 1;
  const updates: Uint8Array[] = [];
  doc.on('update', (update: Uint8Array) => updates.push(update));
  doc.getText('t').insert(0, 'h');
  doc.getText('t').insert(1, 'i');
  return {
    title: 'Hi',
    room: 'hi',
    startedAt: 1000,
    duration: 500,
    base: new Uint8Array([0, 0]),
    clients: [{ slot: 'a', letter: 'A', name: 'Client A', clientId: 1, leftAt: undefined }],
    updates: updates.map((update, index) => ({
      slot: 'a' as const,
      client: 1,
      at: 100 * (index + 1),
      update,
      reachedAt: 250,
    })),
    cables: [{ slot: 'a', client: 1, at: 150, online: false, position: 1 }],
  };
}

/** The stored JSON of {@link recording}, changed by `edit`. */
function stored(edit: (raw: Record<string, unknown>) => void): string {
  const raw = JSON.parse(serializeHistory(recording())) as Record<string, unknown>;
  edit(raw);
  return JSON.stringify(raw);
}

const firstUpdate = (raw: Record<string, unknown>) =>
  (raw.updates as Record<string, unknown>[])[0] as Record<string, unknown>;

describe('stored recordings', () => {
  it('survive serialization', () => {
    const history = recording();
    expect(parseHistory(serializeHistory(history))).toEqual(history);
  });

  it.each<[string, string]>([
    ['not JSON', 'not json'],
    ['another shape', '{"nope":1}'],
    // Parsed before, then crashed the replay: no format, no clients and no cables.
    ['the old unversioned shape', '{"base":"AAA=","updates":[]}'],
    ['another version', stored((raw) => (raw.version = 2))],
    ['missing cables', stored((raw) => delete raw.cables)],
    ['a title that is not text', stored((raw) => (raw.title = 7))],
    ['a negative duration', stored((raw) => (raw.duration = -1))],
    ['base that is not base64', stored((raw) => (raw.base = '%%%'))],
    ['an update that is not base64', stored((raw) => (firstUpdate(raw).update = '***'))],
    ['an update that does not decode', stored((raw) => (firstUpdate(raw).update = 'AQID'))],
    ['an update by an unlisted client', stored((raw) => (firstUpdate(raw).client = 99))],
    ['an update in the wrong slot', stored((raw) => (firstUpdate(raw).slot = 'b'))],
    ['an unknown slot', stored((raw) => (firstUpdate(raw).slot = 'z'))],
    ['times going back', stored((raw) => (firstUpdate(raw).at = 10_000))],
    ['a missing update time', stored((raw) => delete firstUpdate(raw).at)],
    [
      'a cable after the last update',
      stored((raw) => ((raw.cables as Record<string, unknown>[])[0]!.position = 9)),
    ],
    [
      'two clients with one id',
      stored((raw) => (raw.clients = [...(raw.clients as unknown[]), ...(raw.clients as [])])),
    ],
    [
      'too many updates',
      stored((raw) => {
        const one = firstUpdate(raw);
        raw.updates = Array.from({ length: HISTORY_LIMITS.updates + 1 }, () => one);
      }),
    ],
  ])('are refused with %s', (_, text) => {
    expect(parseHistory(text)).toBeNull();
  });

  it('refuses text over the size limit before parsing it', () => {
    const parse = vi.spyOn(JSON, 'parse');
    expect(parseHistory(' '.repeat(HISTORY_LIMITS.text + 1))).toBeNull();
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
  });
});

/** Session storage with a quota, as the store sees it. */
function fakeStorage() {
  const items = new Map<string, string>();
  const storage = {
    items,
    quota: Infinity,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (value.length > storage.quota) throw new DOMException('full', 'QuotaExceededError');
      items.set(key, value);
    },
    removeItem: (key: string) => {
      items.delete(key);
    },
  };
  return storage;
}

describe('handing a recording to the timeline', () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps it in session storage for a reload', async () => {
    const storage = fakeStorage();
    vi.stubGlobal('sessionStorage', storage);
    const store = await import('./store');
    store.setTimelineHistory(recording());
    expect(store.timelineRecording()?.persisted).toBe(true);
    vi.resetModules();
    const reloaded = await import('./store');
    expect(reloaded.timelineRecording()?.history).toEqual(recording());
  });

  it('drops the stored run and says so when a new one does not fit', async () => {
    const storage = fakeStorage();
    vi.stubGlobal('sessionStorage', storage);
    const store = await import('./store');
    store.setTimelineHistory({ ...recording(), title: 'Old run' });
    // The next run is too big for what is left.
    storage.quota = (storage.items.values().next().value ?? '').length;
    const big = { ...recording(), title: 'New run with a longer title' };
    store.setTimelineHistory(big);
    expect(store.timelineRecording()).toEqual({ history: big, persisted: false });
    expect(storage.items.size).toBe(0);
    // A reload finds nothing, rather than the old run.
    vi.resetModules();
    expect((await import('./store')).timelineRecording()).toBeNull();
  });

  it('removes a stored recording it cannot read', async () => {
    const storage = fakeStorage();
    storage.items.set('mergeline:timeline', '{"base":"AAA=","updates":[]}');
    vi.stubGlobal('sessionStorage', storage);
    const store = await import('./store');
    expect(store.timelineRecording()).toBeNull();
    expect(storage.items.size).toBe(0);
  });
});
