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
});
