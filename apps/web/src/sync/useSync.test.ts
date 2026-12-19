// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { webcrypto } from 'node:crypto';
import { Awareness, DocumentStore, YjsDocument, yjsEngine } from '@mergeline/editor';
import {
  DocumentCipher,
  encodeSecret,
  generateSecret,
  SimulatedLink,
  webSocketTransport,
} from '@mergeline/sync';
import type * as SyncModule from '@mergeline/sync';
import { MemoryUpdateLog, RoomHost } from '@mergeline/sync/server';
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { beginRotation, createKey, getKey, MAX_PENDING_KEYS } from '../e2e/keyStore';
import { capturedKeyStored, watchLocationForKeys } from '../e2e/link';
import type * as RelayModule from './relay';
import { useSync } from './useSync';

vi.mock('@mergeline/sync', async (original) => ({
  ...(await original<typeof SyncModule>()),
  webSocketTransport: vi.fn(),
}));

vi.mock('./relay', async (original) => ({
  ...(await original<typeof RelayModule>()),
  fetchRoomToken: () => Promise.resolve(''),
}));

describe('opening documents through sync', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  beforeEach(() => {
    vi.stubGlobal('crypto', webcrypto);
  });
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.unstubAllGlobals();
  });

  async function setup(id: string) {
    const log = new MemoryUpdateLog();
    const host = new RoomHost({ log });
    cleanups.push(() => host.close());
    const link = new SimulatedLink({ accept: (socket) => host.accept(id, socket, 'browser') });
    vi.mocked(webSocketTransport).mockReturnValue(link.transport);
    const store = await DocumentStore.open({ engine: yjsEngine });
    cleanups.push(() => store.close());
    await store.ensure(id);

    const open = () => {
      const doc = new YjsDocument(id);
      const awareness = new Awareness(doc.ydoc);
      const view = renderHook(() => useSync(doc, store, awareness));
      cleanups.push(async () => {
        view.unmount();
        awareness.destroy();
        await doc.destroy();
      });
      return { doc, view };
    };
    return { log, link, open };
  }

  it('opens a plain document after the relay refuses the link key', async () => {
    const id = 'plain-link';
    const { log, open } = await setup(id);
    const relayDoc = new Y.Doc();
    relayDoc.getText('t').insert(0, 'Plain document');
    await log.appendUpdate(id, Y.encodeStateAsUpdate(relayDoc));
    relayDoc.destroy();

    const oldPath = window.location.href;
    window.history.replaceState(null, '', `/d/${id}#k=${encodeSecret(generateSecret())}`);
    const stop = watchLocationForKeys();
    cleanups.push(() => {
      stop();
      window.history.replaceState(null, '', oldPath);
    });
    await capturedKeyStored();
    expect(await getKey(id)).toBeDefined();
    const { doc, view } = open();

    await waitFor(() => {
      expect(view.result.current.encryption.status).toBe('plain');
      expect(view.result.current.open).toBe(true);
    });
    expect(doc.ydoc.getText('t').toString()).toBe('Plain document');
    expect(await getKey(id)).toBeUndefined();
  });

  it('clears exhausted pending rotations when the same provider reconnects with the current key', async () => {
    const id = 'rotation-reconnect';
    const { log, link, open } = await setup(id);
    const { secret } = await createKey(id);
    const cipher = await DocumentCipher.create(id, secret);
    await log.claimRoomKey(id, cipher.verifier);
    const { view } = open();
    await waitFor(() => expect(view.result.current.state).toBe('synced'));

    for (let attempt = 0; attempt < MAX_PENDING_KEYS; attempt++) {
      await beginRotation(id, secret, generateSecret());
    }
    link.setOnline(false);
    await waitFor(() => expect(view.result.current.state).toBe('offline'));
    link.setOnline(true);

    await waitFor(async () => expect((await getKey(id))?.pending).toBeUndefined(), {
      timeout: 3_000,
    });
    await expect(beginRotation(id, secret, generateSecret())).resolves.toBeDefined();
  });
});
