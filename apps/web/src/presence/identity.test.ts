// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  createIdentity,
  IDENTITY_KEY,
  IdentityStore,
  loadIdentity,
  parseIdentity,
  updateIdentity,
} from './identity';

function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  };
}

describe('identity', () => {
  it('creates a guest with a palette slot', () => {
    expect(createIdentity(() => 0)).toEqual({ name: 'Guest 1000', slot: 'a' });
    expect(createIdentity(() => 0.99)).toEqual({ name: 'Guest 9910', slot: 'd' });
  });

  it('creates an identity once and keeps it across loads', () => {
    const storage = memoryStorage();
    const first = loadIdentity(storage, () => 0.5);
    expect(storage.items.get(IDENTITY_KEY)).toBe(JSON.stringify(first));
    expect(loadIdentity(storage, () => 0)).toEqual(first);
  });

  it('replaces a stored identity that is not valid', () => {
    for (const raw of [
      '{',
      '[]',
      'null',
      '{"name":"Mira","slot":"z"}',
      '{"name":" ","slot":"a"}',
    ]) {
      const storage = memoryStorage({ [IDENTITY_KEY]: raw });
      expect(loadIdentity(storage, () => 0)).toEqual({ name: 'Guest 1000', slot: 'a' });
    }
  });

  it('cleans a stored name', () => {
    expect(parseIdentity('{"name":"Mi\\u202era","slot":"b"}')).toEqual({ name: 'Mira', slot: 'b' });
  });

  it('works when storage throws', () => {
    const broken = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    expect(loadIdentity(broken, () => 0)).toEqual({ name: 'Guest 1000', slot: 'a' });
    expect(loadIdentity(null, () => 0)).toEqual({ name: 'Guest 1000', slot: 'a' });
  });

  it('keeps the previous name when the new one is empty', () => {
    const current = { name: 'Mira', slot: 'b' } as const;
    expect(updateIdentity(current, { name: '  ' })).toEqual(current);
    expect(updateIdentity(current, { name: ' Tomas ' })).toEqual({ name: 'Tomas', slot: 'b' });
    expect(updateIdentity(current, { slot: 'c' })).toEqual({ name: 'Mira', slot: 'c' });
  });

  it('persists a rename and notifies subscribers', () => {
    const storage = memoryStorage();
    const store = new IdentityStore(storage, () => 0);
    let calls = 0;
    const unsubscribe = store.subscribe(() => calls++);
    store.set({ name: 'Ada' });
    store.set({ name: 'Ada' });
    expect(calls).toBe(1);
    expect(parseIdentity(storage.items.get(IDENTITY_KEY) ?? null)).toEqual({
      name: 'Ada',
      slot: 'a',
    });
    // A new page in the same browser gets the stored identity.
    expect(new IdentityStore(storage).get()).toEqual({ name: 'Ada', slot: 'a' });
    unsubscribe();
  });

  it('applies a change to what another tab stored meanwhile', () => {
    const storage = memoryStorage();
    const first = new IdentityStore(storage, () => 0);
    const second = new IdentityStore(storage);
    first.set({ name: 'Ada' });
    // The second tab has not heard of the rename yet and changes the colour.
    second.set({ slot: 'c' });
    expect(second.get()).toEqual({ name: 'Ada', slot: 'c' });
    expect(parseIdentity(storage.items.get(IDENTITY_KEY) ?? null)).toEqual({
      name: 'Ada',
      slot: 'c',
    });
  });

  it('follows the stored value, not a late storage event', () => {
    const storage = memoryStorage();
    const first = new IdentityStore(storage, () => 0);
    const second = new IdentityStore(storage);
    let calls = 0;
    const unsubscribe = second.subscribe(() => calls++);
    first.set({ name: 'Ada' });
    const stale = storage.items.get(IDENTITY_KEY) ?? null;
    first.set({ name: 'Ada L' });
    // Events of both renames arrive late and out of order.
    const announce = (newValue: string | null) =>
      window.dispatchEvent(new StorageEvent('storage', { key: IDENTITY_KEY, newValue }));
    announce(storage.items.get(IDENTITY_KEY) ?? null);
    announce(stale);
    expect(second.get().name).toBe('Ada L');
    expect(calls).toBe(1);
    // A change of another key is ignored; clearing the storage keeps the identity.
    window.dispatchEvent(new StorageEvent('storage', { key: 'other', newValue: 'x' }));
    storage.items.clear();
    window.dispatchEvent(new StorageEvent('storage', { key: null }));
    expect(second.get().name).toBe('Ada L');
    unsubscribe();
  });

  it('catches up with changes made while nobody was subscribed', () => {
    const storage = memoryStorage();
    const first = new IdentityStore(storage, () => 0);
    const second = new IdentityStore(storage);
    first.set({ name: 'Ada' });
    expect(second.get().name).toBe('Guest 1000');
    let calls = 0;
    const unsubscribe = second.subscribe(() => calls++);
    expect(second.get().name).toBe('Ada');
    expect(calls).toBe(1);
    unsubscribe();
  });
});
