// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { generateSecret } from '@mergeline/sync';
import { describe, expect, it, vi } from 'vitest';
import { createEncryptedDocument } from './createDocument';
import {
  abandonRotation,
  beginRotation,
  candidates,
  createKey,
  getKey,
  isPlainVerified,
  isTrusted,
  KeyConflictError,
  markPlain,
  MAX_PENDING_KEYS,
  promoteKey,
  rejectKey,
  rejectPlainKey,
  stageKey,
  withDocumentLock,
} from './keyStore';
import { capturedKeyStored, watchLocationForKeys } from './link';

let counter = 0;
const newId = () => `doc-${Date.now()}-${counter++}`;

describe('key store', () => {
  it('stages a key from a link instead of overwriting a key that works', async () => {
    const id = newId();
    const created = await createKey(id);
    await promoteKey(id, created.secret);
    const outdated = generateSecret();
    await stageKey(id, outdated);
    let record = (await getKey(id))!;
    expect(record.secret).toEqual(created.secret);
    expect(record.staged).toEqual(outdated);
    // The link key is tried first.
    expect(candidates(record)[0]).toEqual(outdated);
    // The relay refuses it: it goes, the working key stays.
    await rejectKey(id, outdated);
    record = (await getKey(id))!;
    expect(record.secret).toEqual(created.secret);
    expect(record.staged).toBeUndefined();
  });

  it('promotes a staged key only once the relay accepted it', async () => {
    const id = newId();
    const created = await createKey(id);
    const fresh = generateSecret();
    await stageKey(id, fresh);
    expect((await getKey(id))!.secret).toEqual(created.secret);
    await promoteKey(id, fresh);
    const record = (await getKey(id))!;
    expect(record.secret).toEqual(fresh);
    expect(record.staged).toBeUndefined();
    expect(record.verifiedAt).toBeDefined();
  });

  it('lets a link replace a key the relay never accepted', async () => {
    const id = newId();
    const first = generateSecret();
    await stageKey(id, first);
    expect(isTrusted((await getKey(id))!)).toBe(false);
    const second = generateSecret();
    await stageKey(id, second);
    expect((await getKey(id))!.secret).toEqual(second);
  });

  it('discards an unverified link key when the relay confirms the document is plain', async () => {
    const id = newId();
    const linked = generateSecret();
    await stageKey(id, linked);
    expect(await rejectPlainKey(id, linked)).toBeUndefined();
    await markPlain(id);

    expect(await getKey(id)).toBeUndefined();
    expect(await isPlainVerified(id)).toBe(true);
  });

  it('keeps a trusted local key when a staged key is refused for a plain room', async () => {
    const id = newId();
    const { secret } = await createKey(id);
    const linked = generateSecret();
    await stageKey(id, linked);
    await rejectPlainKey(id, linked);

    expect(candidates((await getKey(id))!)).toEqual([secret]);
  });

  it('keeps a pending rotation key until a connection shows which key works', async () => {
    const id = newId();
    const { secret } = await createKey(id);
    const next = generateSecret();
    await beginRotation(id, secret, next);
    // The answer was lost: nothing is abandoned. The old key is refused on reconnect.
    await rejectKey(id, secret);
    let record = (await getKey(id))!;
    expect(record.secret).toEqual(secret);
    expect(candidates(record)).toEqual([secret, next]);
    // The relay accepts the pending key: it becomes the key.
    await promoteKey(id, next);
    record = (await getKey(id))!;
    expect(record.secret).toEqual(next);
    expect(record.source).toBe('rotated');
    expect(record.pending).toBeUndefined();
  });

  it('clears earlier pending rotations when a reconnect accepts the current key', async () => {
    const id = newId();
    const { secret } = await createKey(id);
    for (let attempt = 0; attempt < MAX_PENDING_KEYS; attempt++) {
      await beginRotation(id, secret, generateSecret());
    }
    const beforeHandshake = (await getKey(id))!;
    expect(beforeHandshake.pending).toHaveLength(MAX_PENDING_KEYS);

    await promoteKey(id, secret, beforeHandshake);
    expect((await getKey(id))?.pending).toBeUndefined();
    const next = generateSecret();
    await beginRotation(id, secret, next);
    expect((await getKey(id))?.pending).toEqual([next]);
  });

  it('keeps a pending rotation started after the accepted handshake began', async () => {
    const id = newId();
    const { secret } = await createKey(id);
    await beginRotation(id, secret, generateSecret());
    const beforeHandshake = (await getKey(id))!;

    const inFlight = generateSecret();
    await beginRotation(id, secret, inFlight);
    await promoteKey(id, secret, beforeHandshake);
    expect((await getKey(id))?.pending).toEqual([inFlight]);
  });

  it('forgets a pending key only when the rotation certainly did not happen', async () => {
    const id = newId();
    const { secret } = await createKey(id);
    const next = generateSecret();
    await beginRotation(id, secret, next);
    await abandonRotation(id, next);
    const record = (await getKey(id))!;
    expect(record.pending).toBeUndefined();
    expect(record.secret).toEqual(secret);
  });

  it('refuses a rotation from a tab whose key is outdated', async () => {
    const id = newId();
    const { secret } = await createKey(id);
    const rotated = generateSecret();
    await beginRotation(id, secret, rotated);
    await promoteKey(id, rotated);
    // A second tab still holding the old key tries to rotate on top of it.
    await expect(beginRotation(id, secret, generateSecret())).rejects.toBeInstanceOf(
      KeyConflictError,
    );
    expect((await getKey(id))!.secret).toEqual(rotated);
  });

  it('changes a record atomically when tabs race', async () => {
    const id = newId();
    const { secret } = await createKey(id);
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => beginRotation(id, secret, generateSecret())),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(
      markPlain,
  MAX_PENDING_KEYS,
    );
    expect((await getKey(id))!.pending).toHaveLength(MAX_PENDING_KEYS);
  });

  it('serializes work per document through Web Locks when available', async () => {
    const request = vi.fn((_name: string, work: () => Promise<unknown>) => work());
    vi.stubGlobal('navigator', { ...navigator, locks: { request } });
    try {
      expect(await withDocumentLock('doc-x', () => Promise.resolve(7))).toBe(7);
      expect(request).toHaveBeenCalledWith('mergeline-key:doc-x', expect.any(Function));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('encrypted document creation', () => {
  it('stores the key before the document exists', async () => {
    let keyedFirst = false;
    const store = {
      ensure: vi.fn(async (id: string, title = '') => {
        keyedFirst = (await getKey(id)) !== undefined;
        return { id, title, createdAt: 0, updatedAt: 0 };
      }),
    };
    const meta = await createEncryptedDocument(store, 'Saved version');
    expect(keyedFirst).toBe(true);
    expect(store.ensure).toHaveBeenCalledWith(meta.id, 'Saved version');
    expect((await getKey(meta.id))?.source).toBe('created');
  });

  it('removes the key again when the document cannot be created', async () => {
    let id = '';
    const store = {
      ensure: vi.fn((docId: string) => {
        id = docId;
        return Promise.reject(new Error('quota exceeded'));
      }),
    };
    await expect(createEncryptedDocument(store)).rejects.toThrow('quota exceeded');
    expect(await getKey(id)).toBeUndefined();
  });
});

describe('fragment capture after startup', () => {
  it('stages a key that arrives by a fragment change and removes it from the address bar', async () => {
    const id = newId();
    const { secret } = await createKey(id);
    await promoteKey(id, secret);
    const target = new EventTarget() as Window & EventTarget;
    const location = { pathname: `/d/${id}`, search: '', hash: '' };
    const replaceState = vi.fn((_state: unknown, _title: string, url: string) => {
      location.hash = url.includes('#') ? url.slice(url.indexOf('#')) : '';
    });
    Object.assign(target, { location, history: { state: null, replaceState } });
    const stop = watchLocationForKeys(target);
    const linked = generateSecret();
    const { encodeSecret } = await import('@mergeline/sync');
    location.hash = `#k=${encodeSecret(linked)}`;
    target.dispatchEvent(new Event('hashchange'));
    expect(location.hash).toBe('');
    await capturedKeyStored();
    const record = (await getKey(id))!;
    expect(record.staged).toEqual(linked);
    expect(record.secret).toEqual(secret);
    stop();
  });
});
