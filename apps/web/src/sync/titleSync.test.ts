import type { DocumentMeta } from '@mergeline/editor';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { META_MAP, syncTitle } from './useSync';

function fakeStore(title: string) {
  let meta: DocumentMeta = { id: 'doc', title, createdAt: 0, updatedAt: 0 };
  const listeners = new Set<() => void>();
  return {
    get: () => Promise.resolve(meta),
    rename: (_id: string, next: string) => {
      meta = { ...meta, title: next };
      for (const listener of listeners) listener();
      return Promise.resolve(meta);
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    title: () => meta.title,
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('title sync', () => {
  it('shares a local rename and adopts a remote one', async () => {
    const ydoc = new Y.Doc();
    const store = fakeStore('Untitled');
    const stop = syncTitle({ id: 'doc', ydoc }, store);
    await settle();
    expect(ydoc.getMap(META_MAP).get('title')).toBeUndefined();

    await store.rename('doc', 'Plans');
    await settle();
    expect(ydoc.getMap(META_MAP).get('title')).toBe('Plans');

    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(ydoc));
    remote.getMap(META_MAP).set('title', 'Shared plans');
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(remote));
    await settle();
    expect(store.title()).toBe('Shared plans');
    stop();
  });

  it('lets a fresh local copy adopt the shared title', async () => {
    const ydoc = new Y.Doc();
    ydoc.getMap(META_MAP).set('title', 'From a friend');
    const store = fakeStore('Untitled');
    const stop = syncTitle({ id: 'doc', ydoc }, store);
    await settle();
    expect(store.title()).toBe('From a friend');
    stop();
  });

  it('shares a deliberate rename back to Untitled', async () => {
    const ydoc = new Y.Doc();
    const store = fakeStore('Untitled');
    const stop = syncTitle({ id: 'doc', ydoc }, store);
    await settle();
    await store.rename('doc', 'Plans');
    await settle();
    expect(ydoc.getMap(META_MAP).get('title')).toBe('Plans');

    await store.rename('doc', 'Untitled');
    await settle();
    expect(store.title()).toBe('Untitled');
    expect(ydoc.getMap(META_MAP).get('title')).toBe('Untitled');
    stop();
  });
});
