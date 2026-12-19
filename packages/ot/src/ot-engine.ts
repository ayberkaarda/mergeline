import { OtClient } from './client.js';
import { decodeMessage, encodeMessage, OtMessageType, type OtMessage } from './codec.js';
import type { Port, VirtualLink } from './network.js';
import { deleteAt, insertAt } from './operation.js';
import { SERVER, type EngineDefinition, type Recorder, type Replica } from './runner.js';
import { OtServer } from './server.js';

const MESSAGE_NAMES: Record<OtMessage['type'], string> = {
  [OtMessageType.Hello]: 'hello',
  [OtMessageType.Submit]: 'submit',
  [OtMessageType.Welcome]: 'welcome',
  [OtMessageType.Broadcast]: 'broadcast',
  [OtMessageType.Ack]: 'ack',
};

function send(
  recorder: Recorder,
  port: Port,
  actor: string,
  peer: string,
  message: OtMessage,
): void {
  recorder.send(port, actor, peer, MESSAGE_NAMES[message.type], encodeMessage(message));
}

interface Session {
  port: Port;
  /** Set by Hello; until then the session receives no broadcasts. */
  site?: string;
  session?: number;
}

/**
 * OT over the virtual network: one {@link OtServer} and one {@link OtClient} per client.
 *
 * Protocol: on connect the client sends Hello with its revision; the server replies with every
 * history entry the client is missing (Broadcast) and Welcome. The client then resends its
 * in-flight operation, already transformed against the catch-up. The server transforms each
 * Submit against the history since its base revision, acks it and broadcasts it.
 */
export const otEngine: EngineDefinition = {
  name: 'ot',
  usesPeerLinks: false,
  create({ scenario, serverLinks, recorder, random }) {
    const server = new OtServer(scenario.initialText);
    const sessions = new Map<VirtualLink, Session>();
    const clients = new Map<string, OtClient>();
    const replicas = new Map<string, Replica>();

    const onServerMessage = (link: VirtualLink, message: OtMessage) => {
      const session = sessions.get(link);
      if (!session) return;
      if (message.type === OtMessageType.Hello) {
        session.site = message.site;
        session.session = message.session;
        const missing = server.since(message.revision);
        missing.forEach((entry, i) => {
          send(recorder, session.port, SERVER, message.site, {
            type: OtMessageType.Broadcast,
            revision: message.revision + i + 1,
            site: entry.site,
            session: entry.session,
            seq: entry.seq,
            op: entry.op,
          });
        });
        send(recorder, session.port, SERVER, message.site, {
          type: OtMessageType.Welcome,
          revision: server.revision,
        });
        return;
      }
      if (
        message.type !== OtMessageType.Submit ||
        session.site === undefined ||
        session.session === undefined
      ) {
        return;
      }
      const site = session.site;
      const result = server.receive(
        site,
        session.session,
        message.revision,
        message.seq,
        message.op,
      );
      if (result.kind === 'duplicate') {
        recorder.event({ actor: SERVER, kind: 'receive', peer: site, detail: 'duplicate ignored' });
        return;
      }
      recorder.text(SERVER, server.document);
      recorder.event({
        actor: SERVER,
        kind: 'transform',
        peer: site,
        transforms: result.transforms,
        op: result.op,
        ...(result.transforms > 0 && { original: message.op }),
        revision: result.revision,
        detail:
          result.transforms === 0
            ? `applied ${site}'s op as revision ${result.revision}`
            : `transformed ${site}'s op against ${result.transforms} concurrent op(s) → revision ${result.revision}`,
        text: server.document,
      });
      send(recorder, session.port, SERVER, site, {
        type: OtMessageType.Ack,
        revision: result.revision,
        seq: message.seq,
      });
      for (const other of sessions.values()) {
        if (other === session || other.site === undefined) continue;
        send(recorder, other.port, SERVER, other.site, {
          type: OtMessageType.Broadcast,
          revision: result.revision,
          site,
          session: session.session,
          seq: message.seq,
          op: result.op,
        });
      }
    };

    for (const { id } of scenario.clients) {
      const link = serverLinks.get(id)!;
      let port: Port | undefined;
      const client = new OtClient({
        site: id,
        document: scenario.initialText,
        session: Math.floor(random(`session:${id}`)() * 2 ** 32),
        submit: (revision, seq, op) => {
          if (port)
            send(recorder, port, id, SERVER, { type: OtMessageType.Submit, revision, seq, op });
        },
      });
      clients.set(id, client);

      link.attach('b', {
        open: (p) => sessions.set(link, { port: p }),
        message: (data) => onServerMessage(link, decodeMessage(data)),
        close: () => sessions.delete(link),
      });
      link.attach('a', {
        open: (p) => {
          port = p;
          recorder.event({ actor: id, kind: 'connect', peer: SERVER, detail: 'connected' });
          send(recorder, p, id, SERVER, {
            type: OtMessageType.Hello,
            site: id,
            session: client.session,
            revision: client.revision,
          });
        },
        message: (data) => {
          const message = decodeMessage(data);
          if (message.type === OtMessageType.Welcome) {
            const resent = client.connect();
            recorder.event({
              actor: id,
              kind: 'connect',
              peer: SERVER,
              detail: resent
                ? `caught up to revision ${client.revision}; resent pending op`
                : `caught up to revision ${client.revision}`,
            });
          } else if (message.type === OtMessageType.Broadcast) {
            const result = client.applyRemote(
              message.revision,
              message.site,
              message.session,
              message.seq,
              message.op,
            );
            if (result === 'ack') {
              recorder.event({
                actor: id,
                kind: 'ack',
                peer: SERVER,
                revision: message.revision,
                detail: `own op confirmed in catch-up as revision ${message.revision}`,
              });
            } else {
              recorder.text(id, client.document);
              recorder.event({
                actor: id,
                kind: 'receive',
                peer: message.site,
                transforms: result.transforms,
                op: result.op,
                ...(result.transforms > 0 && { original: message.op }),
                revision: message.revision,
                detail:
                  result.transforms === 0
                    ? `applied ${message.site}'s op (revision ${message.revision})`
                    : `applied ${message.site}'s op after transforming against ${result.transforms} pending local op(s)`,
                text: client.document,
              });
            }
          } else if (message.type === OtMessageType.Ack) {
            if (client.acknowledge(message.revision, message.seq)) {
              recorder.event({
                actor: id,
                kind: 'ack',
                peer: SERVER,
                revision: message.revision,
                detail: `op confirmed as revision ${message.revision}`,
              });
            }
          }
        },
        close: () => {
          port = undefined;
          client.disconnect();
          recorder.event({ actor: id, kind: 'disconnect', peer: SERVER, detail: 'disconnected' });
        },
      });

      const edit = (op: Parameters<OtClient['applyLocal']>[0]) => {
        if (!client.applyLocal(op)) {
          recorder.event({
            actor: id,
            kind: 'queued',
            detail: !client.connected
              ? `offline: ${client.pendingCount} pending op(s) wait for the server`
              : 'buffered until the in-flight op is confirmed',
          });
        }
      };
      replicas.set(id, {
        text: () => client.document,
        insert: (index, text) => edit(insertAt(client.document.length, index, text)),
        delete: (index, length) => edit(deleteAt(client.document.length, index, length)),
      });
    }

    return {
      replicas,
      serverText: () => server.document,
      serverWork: () => ({ transforms: server.transforms, operations: server.revision }),
      clientTransforms: () => [...clients.values()].reduce((sum, c) => sum + c.transforms, 0),
      pending: () =>
        Object.fromEntries([...clients].map(([id, client]) => [id, client.pendingCount])),
    };
  },
};
