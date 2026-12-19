import * as Y from 'yjs';
import { Reader, Writer } from './bytes.js';
import type { Port, VirtualLink } from './network.js';
import { SERVER, type EngineDefinition, type Replica } from './runner.js';

/**
 * The CRDT side of the comparison: Yjs documents synced with the same handshake as Mergeline's
 * relay protocol (docs/protocol.md), over the same virtual network as the OT engine.
 *
 * Modelled: Hello carries the state vector, Diff answers with exactly what the other side is
 * missing plus its own state vector, the opener sends back what the responder is missing, and
 * live changes travel as Update frames (acknowledged by the relay). The relay only stores and
 * forwards; it never rewrites an update. Peer links use the same handshake without acks, which is
 * how CRDT replicas keep merging while the relay is down.
 *
 * Not modelled: room tokens, awareness, chunking, persistence latency and compaction. Frames are
 * smaller than the real protocol's by the doc id and token in Hello.
 */

const MessageType = { Hello: 0, Diff: 1, Update: 2, Ack: 3 } as const;
const NAMES = ['hello', 'diff', 'update', 'ack'] as const;
const VERSION = 1;
const TEXT = 'text';

interface Connection {
  port: Port;
  peer: string;
  /** Live updates flow once the handshake has covered everything before them. */
  synced: boolean;
  nextRef: number;
}

interface CrdtNode {
  id: string;
  doc: Y.Doc;
  isRelay: boolean;
  connections: Set<Connection>;
}

function isEmptyUpdate(update: Uint8Array): boolean {
  // No structs and an empty delete set.
  return update.length === 2 && update[0] === 0 && update[1] === 0;
}

export const crdtEngine: EngineDefinition = {
  name: 'crdt',
  usesPeerLinks: true,
  create({ scenario, serverLinks, peerLinks, recorder, random }) {
    // Yjs picks a random 32-bit client id per document, and ids are written into every update and
    // state vector as varints. Small sequential ids would shrink frames unrealistically, so draw
    // representative random ids from a seeded stream (deterministic per scenario seed).
    const drawId = random('yjs-client-ids');
    const used = new Set<number>();
    const clientId = () => {
      for (;;) {
        const id = Math.floor(drawId() * 2 ** 32);
        if (!used.has(id)) {
          used.add(id);
          return id;
        }
      }
    };
    const seed = new Y.Doc();
    seed.clientID = clientId();
    seed.getText(TEXT).insert(0, scenario.initialText);
    const initial = Y.encodeStateAsUpdate(seed);
    seed.destroy();

    let relayChanges = 0;
    const makeNode = (id: string, clientID: number, isRelay: boolean): CrdtNode => {
      const doc = new Y.Doc();
      doc.clientID = clientID;
      Y.applyUpdate(doc, initial);
      const node: CrdtNode = { id, doc, isRelay, connections: new Set() };
      doc.on('update', (update: Uint8Array, origin: unknown) => {
        if (origin instanceof Object && node.connections.has(origin as Connection)) {
          const from = (origin as Connection).peer;
          recorder.text(id, doc.getText(TEXT).toString());
          if (isRelay) relayChanges++;
          recorder.event({
            actor: id,
            kind: 'receive',
            peer: from,
            bytes: update.length,
            detail: isRelay ? `stored update from ${from}` : `merged update from ${from}`,
            text: doc.getText(TEXT).toString(),
          });
        }
        for (const connection of node.connections) {
          if (connection === origin || !connection.synced) continue;
          sendUpdate(node, connection, update);
        }
      });
      return node;
    };

    const send = (node: CrdtNode, connection: Connection, type: number, frame: Writer) => {
      recorder.send(connection.port, node.id, connection.peer, NAMES[type]!, frame.finish());
    };
    const header = (type: number) => new Writer().uint(VERSION).uint(type);
    const sendUpdate = (node: CrdtNode, connection: Connection, update: Uint8Array) => {
      const ref = connection.nextRef++;
      send(
        node,
        connection,
        MessageType.Update,
        header(MessageType.Update).uint(ref).bytes(update),
      );
    };

    const onMessage = (node: CrdtNode, connection: Connection, data: Uint8Array) => {
      const r = new Reader(data);
      if (r.uint() !== VERSION) throw new Error('unsupported version');
      const type = r.uint();
      switch (type) {
        case MessageType.Hello: {
          const remoteVector = r.bytes();
          r.end();
          const diff = Y.encodeStateAsUpdate(node.doc, remoteVector);
          send(
            node,
            connection,
            MessageType.Diff,
            header(MessageType.Diff).bytes(diff).bytes(Y.encodeStateVector(node.doc)),
          );
          connection.synced = true;
          break;
        }
        case MessageType.Diff: {
          const update = r.bytes();
          const remoteVector = r.bytes();
          r.end();
          Y.applyUpdate(node.doc, update, connection);
          const missing = Y.encodeStateAsUpdate(node.doc, remoteVector);
          if (!isEmptyUpdate(missing)) sendUpdate(node, connection, missing);
          connection.synced = true;
          break;
        }
        case MessageType.Update: {
          const ref = r.uint();
          const update = r.bytes();
          r.end();
          Y.applyUpdate(node.doc, update, connection);
          if (node.isRelay)
            send(node, connection, MessageType.Ack, header(MessageType.Ack).uint(ref));
          break;
        }
        case MessageType.Ack:
          r.uint();
          r.end();
          recorder.event({
            actor: node.id,
            kind: 'ack',
            peer: connection.peer,
            detail: 'update stored by relay',
          });
          break;
        default:
          throw new Error(`unknown message type ${type}`);
      }
    };

    /** Wires one end of a link; the `opener` end starts the handshake. */
    const wire = (link: VirtualLink, side: 'a' | 'b', node: CrdtNode, peer: string) => {
      let connection: Connection | undefined;
      link.attach(side, {
        open: (port) => {
          connection = { port, peer, synced: false, nextRef: 0 };
          node.connections.add(connection);
          if (side === 'a') {
            recorder.event({
              actor: node.id,
              kind: 'connect',
              peer,
              detail: `connected to ${peer}`,
            });
            send(
              node,
              connection,
              MessageType.Hello,
              header(MessageType.Hello).bytes(Y.encodeStateVector(node.doc)),
            );
          }
        },
        message: (data) => {
          if (connection) onMessage(node, connection, data);
        },
        close: () => {
          if (!connection) return;
          node.connections.delete(connection);
          connection = undefined;
          if (side === 'a') {
            recorder.event({ actor: node.id, kind: 'disconnect', peer, detail: `lost ${peer}` });
          }
        },
      });
    };

    const relay = makeNode(SERVER, clientId(), true);
    const nodes = new Map<string, CrdtNode>();
    for (const { id } of scenario.clients) nodes.set(id, makeNode(id, clientId(), false));
    for (const [id, link] of serverLinks) {
      wire(link, 'b', relay, id);
      wire(link, 'a', nodes.get(id)!, SERVER);
    }
    for (const link of peerLinks) {
      wire(link, 'b', nodes.get(link.b.id)!, link.a.id);
      wire(link, 'a', nodes.get(link.a.id)!, link.b.id);
    }

    const replicas = new Map<string, Replica>();
    for (const [id, node] of nodes) {
      const text = node.doc.getText(TEXT);
      const queued = () => {
        if ([...node.connections].some((c) => c.synced)) return;
        recorder.event({
          actor: id,
          kind: 'queued',
          detail: 'no connection: the change stays in the local document until the next handshake',
        });
      };
      replicas.set(id, {
        text: () => text.toString(),
        insert: (index, value) => {
          text.insert(index, value);
          queued();
        },
        delete: (index, length) => {
          text.delete(index, length);
          queued();
        },
      });
    }

    return {
      replicas,
      serverText: () => relay.doc.getText(TEXT).toString(),
      serverWork: () => ({ transforms: 0, operations: relayChanges }),
      clientTransforms: () => 0,
      // A client still has pending work if merging its state would change the relay's copy.
      pending: () => {
        const relayState = Y.encodeStateAsUpdate(relay.doc);
        return Object.fromEntries(
          [...nodes].map(([id, node]) => {
            const probe = new Y.Doc();
            Y.applyUpdate(probe, relayState);
            let changes = 0;
            probe.on('update', () => changes++);
            Y.applyUpdate(probe, Y.encodeStateAsUpdate(node.doc));
            probe.destroy();
            return [id, changes > 0 ? 1 : 0];
          }),
        );
      },
    };
  },
};
