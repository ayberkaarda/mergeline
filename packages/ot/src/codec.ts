import { CodecError, Reader, Writer } from './bytes.js';
import { isDelete, isInsert, operation, type Component, type Operation } from './operation.js';

/**
 * Binary wire format of the OT protocol. Integers use unsigned LEB128 varints like Mergeline's
 * sync protocol, so that message sizes of the two approaches can be compared fairly; strings are
 * lossless UTF-16 code units (see `bytes.ts`).
 *
 * A client is identified by its `site` (which also breaks insert ties) and a `session` number
 * chosen per client instance. Sequence numbers count per session, so a client recreated from
 * saved state starts a new session instead of colliding with the sequence numbers of the old one.
 */

export const OtMessageType = {
  Hello: 0,
  Submit: 1,
  Welcome: 2,
  Broadcast: 3,
  Ack: 4,
} as const;
export type OtMessageType = (typeof OtMessageType)[keyof typeof OtMessageType];

/** client → server: open a session; the server replies with every op after `revision`. */
export interface HelloMessage {
  type: typeof OtMessageType.Hello;
  site: string;
  session: number;
  revision: number;
}

/** client → server: an operation based on server revision `revision`. */
export interface SubmitMessage {
  type: typeof OtMessageType.Submit;
  revision: number;
  seq: number;
  op: Operation;
}

/** server → client: the catch-up after a Hello is complete. */
export interface WelcomeMessage {
  type: typeof OtMessageType.Welcome;
  revision: number;
}

/** server → client: the operation that produced server revision `revision`. */
export interface BroadcastMessage {
  type: typeof OtMessageType.Broadcast;
  revision: number;
  site: string;
  session: number;
  seq: number;
  op: Operation;
}

/** server → client: the client's operation `seq` became server revision `revision`. */
export interface AckMessage {
  type: typeof OtMessageType.Ack;
  revision: number;
  seq: number;
}

export type OtMessage =
  HelloMessage | SubmitMessage | WelcomeMessage | BroadcastMessage | AckMessage;

const VERSION = 1;
function writeOp(w: Writer, op: Operation): void {
  w.uint(op.components.length);
  for (const c of op.components) {
    if (isInsert(c)) w.uint(1).string(c.insert);
    else if (isDelete(c)) w.uint(2).uint(c.delete);
    else w.uint(0).uint(c.retain);
  }
}

function readOp(r: Reader): Operation {
  const count = r.uint();
  const components: Component[] = [];
  for (let i = 0; i < count; i++) {
    const tag = r.uint();
    if (tag === 0) components.push({ retain: r.uint() });
    else if (tag === 1) components.push({ insert: r.string() });
    else if (tag === 2) components.push({ delete: r.uint() });
    else throw new CodecError(`unknown component tag ${tag}`);
  }
  return operation(components);
}

export { CodecError };

export function encodeMessage(message: OtMessage): Uint8Array {
  const w = new Writer();
  w.uint(VERSION);
  w.uint(message.type);
  switch (message.type) {
    case OtMessageType.Hello:
      w.string(message.site);
      w.uint(message.session);
      w.uint(message.revision);
      break;
    case OtMessageType.Submit:
      w.uint(message.revision);
      w.uint(message.seq);
      writeOp(w, message.op);
      break;
    case OtMessageType.Welcome:
      w.uint(message.revision);
      break;
    case OtMessageType.Broadcast:
      w.uint(message.revision);
      w.string(message.site);
      w.uint(message.session);
      w.uint(message.seq);
      writeOp(w, message.op);
      break;
    case OtMessageType.Ack:
      w.uint(message.revision);
      w.uint(message.seq);
      break;
  }
  return w.finish();
}

export function decodeMessage(bytes: Uint8Array): OtMessage {
  const r = new Reader(bytes);
  const version = r.uint();
  if (version !== VERSION) throw new CodecError(`unsupported version ${version}`);
  const type = r.uint();
  let message: OtMessage;
  switch (type) {
    case OtMessageType.Hello:
      message = { type, site: r.string(), session: r.uint(), revision: r.uint() };
      break;
    case OtMessageType.Submit:
      message = { type, revision: r.uint(), seq: r.uint(), op: readOp(r) };
      break;
    case OtMessageType.Welcome:
      message = { type, revision: r.uint() };
      break;
    case OtMessageType.Broadcast:
      message = {
        type,
        revision: r.uint(),
        site: r.string(),
        session: r.uint(),
        seq: r.uint(),
        op: readOp(r),
      };
      break;
    case OtMessageType.Ack:
      message = { type, revision: r.uint(), seq: r.uint() };
      break;
    default:
      throw new CodecError(`unknown message type ${type}`);
  }
  r.end();
  return message;
}
