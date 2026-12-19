import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { DocumentCipher, generateSecret } from './e2e.js';
import { SimulatedLink } from './memory-transport.js';
import {
  AckStatus,
  decodeMessage,
  encodeMessage,
  MessageType,
  type Message,
  type SealedAckMessage,
  type SealedDiffMessage,
} from './protocol.js';
import { SyncProvider, type SyncProviderOptions } from './provider.js';
import { MemoryUpdateLog, RoomHost } from './server.js';
import { waitFor } from './test-utils.js';

/**
 * A key holder who turns against the room, step by step:
 *
 * 1. It reads the victim's sender id and counter from an update it decrypts, and stores updates
 *    of its own under the victim's next counters, so a replay filter keyed on those values
 *    would drop the victim's real edits on every other replica.
 * 2. An honest member then compacts. Its snapshot becomes the recovery base and the log it
 *    covers is pruned, so whatever its replica lacks is gone from the relay.
 * 3. Separately, the attacker replaces the honest member's checkpoint with an empty one under
 *    the same sequence number, just before the honest member names that checkpoint as its base.
 *
 * Neither may lose the victim's edits: every honest replica, a late joiner and a document rebuilt
 * from the relay's recovery base and log must hold them.
 */

const DOC = 'sealed-chain';

/** Waits up to `timeoutMs` for `condition` without failing, so the assertion after it reports. */
async function settle(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
const COMPACT_EVERY = 3;
const FAST_BACKOFF = { baseMs: 5, maxMs: 40 };

describe('replayed counters followed by compaction', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function room() {
    const log = new MemoryUpdateLog();
    const host = new RoomHost({
      log,
      idleRoomMs: 20,
      minSnapshotUpdates: 1,
      minSnapshotIntervalMs: 0,
    });
    cleanups.push(() => host.close());
    const secret = generateSecret();
    const cipher = () => DocumentCipher.create(DOC, secret);

    async function member(options: SyncProviderOptions = {}) {
      const received: Message[] = [];
      const link = new SimulatedLink({
        accept: (socket) => {
          const handle = host.accept(
            DOC,
            {
              send: (frame) => {
                received.push(decodeMessage(frame));
                return socket.send(frame);
              },
              close: (code, reason) => socket.close(code, reason),
            },
            `member-${received.length}-${Math.random()}`,
          );
          return { receive: (frame) => handle.receive(frame), closed: () => handle.closed() };
        },
      });
      const doc = new Y.Doc();
      const provider = new SyncProvider(doc, DOC, link.transport, {
        backoff: FAST_BACKOFF,
        ackTimeoutMs: 2_000,
        encryption: await cipher(),
        ...options,
      });
      cleanups.push(() => provider.destroyAsync());
      /** Answers to this member's own uploads; only the victim sends updates. */
      const snapshotAcks = () =>
        received.filter(
          (message): message is SealedAckMessage => message.type === MessageType.SealedAck,
        );
      return { doc, text: doc.getText('t'), provider, received, snapshotAcks };
    }

    /** The attacker: a raw connection that holds the key and speaks the protocol by hand. */
    async function attacker() {
      const keys = await cipher();
      const received: Message[] = [];
      const handle = host.accept(
        DOC,
        { send: (frame) => void received.push(decodeMessage(frame)), close: () => undefined },
        'attacker',
      );
      const say = (message: Message) => handle.receive(encodeMessage(message));
      const hello = async (afterSeq: number) => {
        const before = received.filter((m) => m.type === MessageType.SealedDiff).length;
        say({ type: MessageType.SealedHello, docId: DOC, token: '', proof: keys.proof, afterSeq });
        await waitFor(
          () => received.filter((m) => m.type === MessageType.SealedDiff).length > before,
        );
        return received
          .filter((m) => m.type === MessageType.SealedDiff)
          .at(-1) as SealedDiffMessage;
      };
      const acks = () =>
        received.filter((m): m is SealedAckMessage => m.type === MessageType.SealedAck);
      let ref = 1;
      const answer = async (sent: number) => {
        await waitFor(() => acks().some((ack) => ack.ref === sent));
        return acks().find((ack) => ack.ref === sent)!;
      };
      return {
        keys,
        hello,
        updatesSeen: () => received.filter((m) => m.type === MessageType.Update).length,
        /** The sender id and counter of every update broadcast to the attacker so far. */
        async observed() {
          const updates = received.filter((m) => m.type === MessageType.Update);
          return Promise.all(updates.map((m) => keys.openUpdate(0, m.update)));
        },
        /** Stores an empty update under someone else's sender id and counter. */
        async impersonate(senderHex: string, counter: number) {
          const sender = Uint8Array.from(Buffer.from(senderHex, 'hex'));
          const update = await keys.sealUpdate(0, sender, counter, Uint8Array.of(0, 0));
          const sent = ref++;
          say({ type: MessageType.Update, ref: sent, update });
          return answer(sent);
        },
        /** Uploads an empty document as a checkpoint covering `uptoSeq`. */
        async emptySnapshot(uptoSeq: number, baseSeq: number, baseDigest: Uint8Array) {
          const sent = ref++;
          say({
            type: MessageType.SealedSnapshot,
            ref: sent,
            uptoSeq,
            baseSeq,
            baseDigest,
            snapshot: await keys.sealSnapshot(0, uptoSeq, Y.encodeStateAsUpdate(new Y.Doc())),
          });
          return answer(sent);
        },
      };
    }

    /** What a client that trusts only the recovery base and the log after it would rebuild. */
    async function restoreFromRecoveryBase(): Promise<string> {
      const keys = await cipher();
      const key = (await log.roomKey(DOC))!;
      const doc = new Y.Doc();
      if (key.baseSeq > 0) {
        const base = (await log.snapshotAt(DOC, key.baseSeq))!;
        Y.applyUpdate(doc, await keys.openSnapshot(key.epoch, key.baseSeq, base.bytes));
      }
      for (const { bytes } of (await log.readUpdates(DOC, key.baseSeq)).updates) {
        Y.applyUpdate(doc, (await keys.openUpdate(key.epoch, bytes)).update);
      }
      return doc.getText('t').toString();
    }

    const lastSeq = async () => (await log.readUpdates(DOC, 0)).updates.at(-1)?.seq ?? 0;
    const waitForSnapshot = async (uptoSeq: number) => {
      const deadline = Date.now() + 5_000;
      while ((await log.latestSnapshot(DOC))?.uptoSeq !== uptoSeq) {
        if (Date.now() > deadline)
          throw new Error(`timed out waiting for a snapshot at ${uptoSeq}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    return { log, member, attacker, restoreFromRecoveryBase, lastSeq, waitForSnapshot };
  }

  /**
   * Runs the first two rounds of the chain. Round one (three updates): the victim's first edit
   * and two updates the attacker stores under the victim's next two counters; the honest member
   * then stores checkpoint 3. Round two: three victim edits, the first two reusing the counters
   * the attacker took; the honest member stores checkpoint 6 and makes 3 the recovery base.
   */
  async function poisonedRoom() {
    const env = await room();
    const victim = await env.member();
    const honest = await env.member({ compactAfterUpdates: COMPACT_EVERY });
    const observer = await env.member();
    await Promise.all([victim, honest, observer].map((m) => m.provider.whenSynced()));
    const attacker = await env.attacker();
    await attacker.hello(0);

    const edit = async (word: string) => {
      victim.text.insert(victim.text.length, word);
      await victim.provider.whenSynced();
    };
    await edit('v1 ');
    await waitFor(() => attacker.updatesSeen() === 1);
    const [first] = await attacker.observed();
    for (const counter of [first!.counter + 1, first!.counter + 2]) {
      expect((await attacker.impersonate(first!.sender, counter)).status).toBe(AckStatus.Stored);
    }
    await env.waitForSnapshot(3);

    for (const word of ['v2 ', 'v3 ', 'v4 ']) await edit(word);
    await env.waitForSnapshot(6);
    expect((await env.log.roomKey(DOC))?.baseSeq).toBe(3);
    return { ...env, victim, honest, observer, attacker, edit };
  }

  const EXPECTED = 'v1 v2 v3 v4 v5 v6 v7 ';

  it("keeps the victim's edits when an honest member's snapshot becomes the recovery base", async () => {
    const {
      victim,
      honest,
      observer,
      edit,
      member,
      log,
      restoreFromRecoveryBase,
      waitForSnapshot,
    } = await poisonedRoom();
    for (const word of ['v5 ', 'v6 ', 'v7 ']) await edit(word);
    await waitForSnapshot(9);
    // Checkpoint 6 is now the recovery base: the log up to it is gone from the relay.
    expect((await log.roomKey(DOC))?.baseSeq).toBe(6);
    expect((await log.readUpdates(DOC, 0)).updates.map(({ seq }) => seq)).toEqual([7, 8, 9]);
    expect(await restoreFromRecoveryBase()).toBe(EXPECTED);

    expect(victim.text.toString()).toBe(EXPECTED);
    await settle(() => observer.text.toString() === EXPECTED);
    expect(honest.text.toString()).toBe(EXPECTED);
    expect(observer.text.toString()).toBe(EXPECTED);
    expect(honest.provider.replaysDropped + observer.provider.replaysDropped).toBe(0);
    const late = await member();
    await settle(() => late.provider.synced && late.text.toString() === EXPECTED);
    expect(late.text.toString()).toBe(EXPECTED);
  }, 15_000);

  it("keeps the victim's edits when the attacker swaps the checkpoint an honest member names", async () => {
    const {
      victim,
      honest,
      observer,
      attacker,
      edit,
      member,
      log,
      restoreFromRecoveryBase,
      lastSeq,
    } = await poisonedRoom();
    const honestCheckpoint = (await log.snapshotAt(DOC, 6))!.bytes;
    // The attacker learns the base digest from an ordinary handshake and stores an empty
    // checkpoint under the same sequence number as the honest one.
    const diff = await attacker.hello(6);
    expect(diff.snapshotSeq).toBe(3);
    expect((await attacker.emptySnapshot(6, 3, diff.baseDigest)).status).toBe(AckStatus.Stored);
    expect((await log.snapshotAt(DOC, 6))!.bytes).not.toEqual(honestCheckpoint);

    // The honest member names checkpoint 6, which it stored itself, as its next base.
    for (const word of ['v5 ', 'v6 ', 'v7 ']) await edit(word);
    expect(await lastSeq()).toBe(9);
    await waitFor(() => honest.snapshotAcks().length === 3);
    expect(await restoreFromRecoveryBase()).toBe(EXPECTED);
    // The swapped checkpoint never became the recovery base, so the log after 3 is kept.
    expect(honest.snapshotAcks()[2]!.status).toBe(AckStatus.Stale);
    expect((await log.roomKey(DOC))?.baseSeq).toBe(3);

    await settle(() => observer.text.toString() === EXPECTED);
    for (const replica of [victim, honest, observer]) {
      expect(replica.text.toString()).toBe(EXPECTED);
    }
    const late = await member();
    await settle(() => late.provider.synced && late.text.toString() === EXPECTED);
    expect(late.text.toString()).toBe(EXPECTED);
  }, 15_000);
});
