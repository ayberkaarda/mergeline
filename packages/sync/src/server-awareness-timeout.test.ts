import * as encoding from 'lib0/encoding';
import type * as Time from 'lib0/time';
import { applyAwarenessUpdate, Awareness } from 'y-protocols/awareness';
import { afterEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { decodeMessage, encodeMessage, MessageType, type Message } from './protocol.js';
import { MemoryUpdateLog, RoomHost } from './server.js';
import { waitFor } from './test-utils.js';

// The awareness timeout reads the time through lib0; this clock replaces it for these tests.
const clock = vi.hoisted(() => ({ now: 1_000_000 }));
vi.mock('lib0/time', async (original) => ({
  ...(await original<typeof Time>()),
  getUnixTime: () => clock.now,
}));

function awarenessBytes(id: number, version: number, name: string): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint(encoder, id);
  encoding.writeVarUint(encoder, version);
  encoding.writeVarString(encoder, JSON.stringify({ user: { name } }));
  return encoding.toUint8Array(encoder);
}

const hosts: RoomHost[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(hosts.splice(0).map((host) => host.close()));
});

/** Moves the simulated clock and runs the awareness checks that fall due. */
function advance(ms: number): void {
  for (let step = 0; step < ms; step += 1_000) {
    clock.now += 1_000;
    vi.advanceTimersByTime(1_000);
  }
}

it('requires a fresh presence announcement after the silent owner state times out', async () => {
  // Only the awareness checks' interval is simulated; message handling runs on real timers.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const host = new RoomHost({ log: new MemoryUpdateLog(), idleRoomMs: 10 });
  hosts.push(host);
  const connect = () => {
    const received: Message[] = [];
    const mirror = new Awareness(new Y.Doc());
    mirror.setLocalState(null);
    const handle = host.accept(
      'doc',
      {
        send: (frame) => {
          const message = decodeMessage(frame);
          received.push(message);
          if (message.type === MessageType.Awareness) {
            applyAwarenessUpdate(mirror, message.update, 'relay');
          }
        },
        close: () => undefined,
      },
      `peer-${Math.random()}`,
    );
    const send = (message: Message) => handle.receive(encodeMessage(message));
    send({
      type: MessageType.Hello,
      docId: 'doc',
      token: '',
      stateVector: Y.encodeStateVector(new Y.Doc()),
    });
    return {
      handle,
      awareness: (update: Uint8Array) => send({ type: MessageType.Awareness, update }),
      synced: () => received.some((message) => message.type === MessageType.Diff),
      nameOf: (id: number) =>
        (mirror.getStates().get(id) as { user?: { name?: string } } | undefined)?.user?.name,
    };
  };

  const old = connect();
  const watcher = connect();
  await waitFor(() => old.synced() && watcher.synced());
  old.awareness(awarenessBytes(7, 3, 'Ada'));
  await waitFor(() => watcher.nameOf(7) === 'Ada');

  // The client reconnected while the relay still holds its half-open previous connection,
  // which never renews and never closes.
  const fresh = connect();
  await waitFor(() => fresh.synced());
  fresh.awareness(awarenessBytes(7, 4, 'Ada again'));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(watcher.nameOf(7)).toBe('Ada');

  advance(27_000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(watcher.nameOf(7)).toBe('Ada');

  // The relay's awareness timeout releases the id; the earlier claim was discarded.
  advance(6_000);
  await waitFor(() => watcher.nameOf(7) === undefined);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(watcher.nameOf(7)).toBeUndefined();

  // The next announcement after the release claims the id.
  fresh.awareness(awarenessBytes(7, 5, 'Ada again'));
  await waitFor(() => watcher.nameOf(7) === 'Ada again');
});
