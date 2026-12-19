import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { type FrameOutcome, type LinkFrame, SimulatedLink } from './memory-transport.js';
import { SyncProvider } from './provider.js';
import { MemoryUpdateLog, RoomHost } from './server.js';
import { waitFor } from './test-utils.js';

const DOC = 'doc-frames';

describe('SimulatedLink frame reports', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  function setup(latencyMs: number) {
    const host = new RoomHost({ log: new MemoryUpdateLog(), idleRoomMs: 20 });
    cleanups.push(() => host.close());
    const frames: LinkFrame[] = [];
    const settled = new Map<number, FrameOutcome>();
    const link = new SimulatedLink({
      accept: (socket) => host.accept(DOC, socket, 'peer'),
      latencyMs,
      onFrame: (frame) => frames.push(frame),
      onFrameSettled: (id, outcome) => settled.set(id, outcome),
    });
    const doc = new Y.Doc();
    const provider = new SyncProvider(doc, DOC, link.transport, {
      backoff: { baseMs: 5, maxMs: 20 },
    });
    cleanups.push(() => provider.destroyAsync());
    return { link, provider, doc, frames, settled };
  }

  it('reports every frame with its arrival time and settles it on delivery', async () => {
    const { link, provider, doc, frames, settled } = setup(30);
    await provider.whenSynced();
    doc.getText('t').insert(0, 'hello');
    await waitFor(() => provider.synced && provider.pendingUpdates === 0 && link.inFlight === 0);

    expect(frames.length).toBeGreaterThanOrEqual(4);
    expect(frames.some((frame) => frame.direction === 'up')).toBe(true);
    expect(frames.some((frame) => frame.direction === 'down')).toBe(true);
    for (const frame of frames) {
      expect(frame.arriveAt - frame.sentAt).toBeGreaterThanOrEqual(30);
      expect(settled.get(frame.id)).toBe('delivered');
    }
  });

  it('settles frames still on the wire as cut when the cable is pulled', async () => {
    const { link, provider, doc, frames, settled } = setup(200);
    await provider.whenSynced();
    doc.getText('t').insert(0, 'lost on the wire');
    await waitFor(() => link.inFlight > 0);
    const travelling = frames.filter((frame) => !settled.has(frame.id));
    link.setOnline(false);

    expect(link.inFlight).toBe(0);
    for (const frame of travelling) expect(settled.get(frame.id)).toBe('cut');
    await waitFor(() => provider.status === 'offline');
    expect(provider.pendingUpdates).toBe(1);
    expect(provider.reconnectAt).toBeGreaterThan(Date.now() - 1);
  });

  it('reports immediate frames when there is no delay', async () => {
    const { link, provider, frames, settled } = setup(0);
    await provider.whenSynced();
    await waitFor(() => link.inFlight === 0);
    expect(frames.length).toBeGreaterThan(0);
    expect([...settled.values()].every((outcome) => outcome === 'delivered')).toBe(true);
  });
});
