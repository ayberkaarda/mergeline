import { MemoryUpdateLog } from '@mergeline/sync/server';
import * as Y from 'yjs';
import type { Slot } from '../scenarios';
import type { ClientLabel } from './ids';
import { decodeOps, OpLog, type OpRecord } from './oplog';

/** Whose state the inspector shows: one of the clients, or the relay. */
export type PartyKey = Slot | 'relay';

export interface Party {
  readonly key: PartyKey;
  /** `A`, `B`, … or `Relay`. */
  readonly letter: string;
  readonly name: string;
  readonly slot: Slot | undefined;
  readonly doc: Y.Doc;
}

interface Attached {
  readonly slot: Slot;
  readonly letter: string;
  readonly doc: Y.Doc;
  readonly detach: () => void;
}

/**
 * The relay's update log that also keeps a copy of the committed document. The relay appends an
 * update right before it applies it to its room, so the copy always equals the relay's state.
 */
export class MirroredUpdateLog extends MemoryUpdateLog {
  readonly #onAppend: (docId: string, update: Uint8Array, peerId: string | undefined) => void;

  constructor(onAppend: (docId: string, update: Uint8Array, peerId: string | undefined) => void) {
    super();
    this.#onAppend = onAppend;
  }

  override async appendUpdate(docId: string, bytes: Uint8Array, peerId?: string) {
    const seq = await super.appendUpdate(docId, bytes);
    this.#onAppend(docId, bytes, peerId);
    return seq;
  }
}

/**
 * Records what the inspector shows: an operation log per party (each client and the relay),
 * kept as updates are made, received and stored, and the documents to read state from. Reading
 * happens only when the inspector draws; recording is a decode per update.
 */
export class InspectorRecorder {
  readonly #listeners = new Set<() => void>();
  readonly #logs = new Map<PartyKey, OpLog>();
  readonly #attached = new Map<Slot, Attached>();
  /** Slots of clients that have left, so their ids still get a colour. */
  readonly #former = new Map<number, Slot>();
  /** Bumped per party whenever its document changes. */
  readonly #revisions = new Map<PartyKey, number>();
  #relayDoc = new Y.Doc();
  #room = '';
  #version = 0;
  #startedAt = Date.now();

  /** When the current scenario started; op-log times count from here. */
  get startedAt(): number {
    return this.#startedAt;
  }

  /** Changes whenever anything recorded changes. */
  get version(): number {
    return this.#version;
  }

  /** The relay's committed state for the lab's room. */
  get relayDoc(): Y.Doc {
    return this.#relayDoc;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** Starts over for a new scenario in `room`: empty logs and an empty relay. */
  reset(room: string): void {
    for (const attached of this.#attached.values()) attached.detach();
    this.#attached.clear();
    this.#former.clear();
    this.#logs.clear();
    this.#revisions.clear();
    this.#relayDoc.destroy();
    this.#relayDoc = new Y.Doc();
    this.#room = room;
    this.#startedAt = Date.now();
    this.#changed('relay');
  }

  /** A log the relay can use; it mirrors every committed update into {@link relayDoc}. */
  createRelayLog(): MirroredUpdateLog {
    return new MirroredUpdateLog((docId, update, peerId) => {
      if (docId !== this.#room) return;
      Y.applyUpdate(this.#relayDoc, update);
      const from = this.#peerLabel(peerId);
      this.#record('relay', update, this.#relayDoc, 'remote', from);
    });
  }

  /**
   * Starts recording a client. `remoteOrigin` is the transaction origin of updates that arrive
   * from the relay (its sync provider). `seed` is the starting content the client already holds:
   * written by itself (`local`) or copied from the author.
   */
  attach(
    slot: Slot,
    letter: string,
    doc: Y.Doc,
    remoteOrigin: unknown,
    seed?: { readonly update: Uint8Array; readonly local: boolean },
  ): void {
    this.#attached.get(slot)?.detach();
    this.#former.delete(doc.clientID);
    if (seed) {
      this.#record(
        slot,
        seed.update,
        doc,
        seed.local ? 'local' : 'remote',
        seed.local ? undefined : 'seed',
      );
    }
    const onUpdate = (update: Uint8Array, origin: unknown) => {
      const remote = origin === remoteOrigin;
      this.#record(slot, update, doc, remote ? 'remote' : 'local', remote ? 'relay' : undefined);
    };
    doc.on('update', onUpdate);
    this.#attached.set(slot, {
      slot,
      letter,
      doc,
      detach: () => doc.off('update', onUpdate),
    });
    this.#changed(slot);
  }

  /** Stops recording a client that leaves the lab; its log is dropped with it. */
  detach(slot: Slot): void {
    const attached = this.#attached.get(slot);
    if (!attached) return;
    attached.detach();
    this.#attached.delete(slot);
    this.#former.set(attached.doc.clientID, slot);
    this.#logs.delete(slot);
    this.#changed(slot);
  }

  /** A network event on a client's cable, logged with that client. */
  network(slot: Slot, note: string): void {
    const attached = this.#attached.get(slot);
    if (!attached) return;
    this.#log(slot).add({
      kind: 'net',
      client: attached.doc.clientID,
      clock: 0,
      length: 0,
      content: null,
      contentKind: 'text',
      origin: null,
      rightOrigin: null,
      at: Date.now(),
      source: 'local',
      from: undefined,
      actor: attached.doc.clientID,
      note,
    });
    this.#changed(slot);
  }

  /** Parties in display order: the clients, then the relay. */
  parties(): Party[] {
    const clients = [...this.#attached.values()]
      .sort((a, b) => a.slot.localeCompare(b.slot))
      .map((attached): Party => ({
        key: attached.slot,
        letter: attached.letter,
        name: `Client ${attached.letter}`,
        slot: attached.slot,
        doc: attached.doc,
      }));
    return [
      ...clients,
      { key: 'relay', letter: 'Relay', name: 'Relay', slot: undefined, doc: this.#relayDoc },
    ];
  }

  rows(party: PartyKey): OpRecord[] {
    return this.#logs.get(party)?.rows() ?? [];
  }

  /** Rows ever recorded for the party. */
  total(party: PartyKey): number {
    return this.#logs.get(party)?.total ?? 0;
  }

  /** Changes whenever the party's document or log changes; cheap to compare. */
  revision(party: PartyKey): number {
    return this.#revisions.get(party) ?? 0;
  }

  /** Slot of a client id: a client on screen, or one that has left. */
  slotOf(client: number): Slot | undefined {
    for (const attached of this.#attached.values()) {
      if (attached.doc.clientID === client) return attached.slot;
    }
    return this.#former.get(client);
  }

  /** `A` for a client on screen; the numeric id for anyone else. */
  label: ClientLabel = (client) => {
    for (const attached of this.#attached.values()) {
      if (attached.doc.clientID === client) return attached.letter;
    }
    return String(client);
  };

  #peerLabel(peerId: string | undefined): string {
    // The lab names relay connections `client-A`, `client-B`, …
    const match = peerId ? /^client-(\w+)$/.exec(peerId) : null;
    return match?.[1] ?? 'seed';
  }

  #clientIdOf(letter: string | undefined): number | undefined {
    for (const attached of this.#attached.values()) {
      if (attached.letter === letter) return attached.doc.clientID;
    }
    return undefined;
  }

  #log(party: PartyKey): OpLog {
    let log = this.#logs.get(party);
    if (!log) {
      log = new OpLog();
      this.#logs.set(party, log);
    }
    return log;
  }

  #record(
    party: PartyKey,
    update: Uint8Array,
    doc: Y.Doc,
    source: 'local' | 'remote',
    from: string | undefined,
  ): void {
    const at = Date.now();
    const log = this.#log(party);
    // Deletions carry no author: they are this party's own when local, the sender's at the
    // relay, and unknown when they arrive from the relay.
    const deleter =
      party === 'relay' ? this.#clientIdOf(from) : source === 'local' ? doc.clientID : undefined;
    for (const op of decodeOps(update, doc)) {
      const actor = op.kind === 'ins' ? op.client : deleter;
      log.add({ ...op, at, source, from, actor, note: undefined });
    }
    this.#changed(party);
  }

  #changed(party: PartyKey): void {
    this.#version++;
    this.#revisions.set(party, (this.#revisions.get(party) ?? 0) + 1);
    for (const listener of [...this.#listeners]) listener();
  }
}
