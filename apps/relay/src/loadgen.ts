import { encodeMessage, MessageType, SyncProvider, webSocketTransport } from '@mergeline/sync';
import * as Y from 'yjs';

/**
 * Demo load generator: bot clients typing into a few rooms so the observability dashboard has
 * something to show. Each bot is a real SyncProvider over a WebSocket. Bots type into the same
 * XML fragment the web editor uses, so opening `/d/<room>` in the app shows them typing, and they
 * go offline now and then, keep editing, and reconnect, which exercises the handshake. A solo
 * room has one visitor who comes and goes, so the relay regularly evicts and compacts it, and
 * with LOADGEN_INTRUDER=true, a client with a forged token is turned away now and then.
 *
 * Environment: RELAY_URL (http://localhost:8787), LOADGEN_ROOMS (3), LOADGEN_BOTS_PER_ROOM (2),
 * LOADGEN_TYPING_MS (mean delay between keystrokes, 250), LOADGEN_ORIGIN (an origin the relay
 * allows, used to request demo room tokens; http://localhost:8080), LOADGEN_INTRUDER (`true` adds
 * the forged-token client; off unless set, and set only by the Compose `demo` service).
 */

const CONTENT_FIELD = 'content';
const SENTENCES = [
  'Local-first software keeps the data on your device. ',
  'Two people edit the same sentence while offline. ',
  'When they reconnect, the state vectors are exchanged. ',
  'Only the missing updates travel over the wire. ',
  'The CRDT orders concurrent inserts deterministically. ',
  'Every replica ends up with exactly the same text. ',
];

interface Options {
  relayUrl: string;
  rooms: number;
  botsPerRoom: number;
  typingMs: number;
  origin: string;
  intruder: boolean;
}

function options(env: NodeJS.ProcessEnv = process.env): Options {
  const int = (name: string, fallback: number) => {
    const value = Number(env[name] ?? fallback);
    if (!Number.isInteger(value) || value < 1) throw new Error(`Invalid ${name}: ${env[name]}`);
    return value;
  };
  return {
    relayUrl: (env.RELAY_URL ?? 'http://localhost:8787').replace(/\/$/, ''),
    rooms: int('LOADGEN_ROOMS', 3),
    botsPerRoom: int('LOADGEN_BOTS_PER_ROOM', 2),
    typingMs: int('LOADGEN_TYPING_MS', 250),
    origin: env.LOADGEN_ORIGIN ?? 'http://localhost:8080',
    intruder: env.LOADGEN_INTRUDER?.trim().toLowerCase() === 'true',
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const between = (min: number, max: number) => min + Math.random() * (max - min);

async function fetchToken(opts: Options, docId: string): Promise<string> {
  const response = await fetch(`${opts.relayUrl}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: opts.origin },
    body: JSON.stringify({ docId }),
  });
  if (!response.ok) throw new Error(`token request failed: ${response.status}`);
  return ((await response.json()) as { token: string }).token;
}

/** Types one keystroke: mostly characters at the bot's cursor, sometimes a backspace. */
function keystroke(doc: Y.Doc, bot: { sentence: string; at: number }): void {
  const fragment = doc.getXmlFragment(CONTENT_FIELD);
  doc.transact(() => {
    if (fragment.length === 0 || (bot.at >= bot.sentence.length && Math.random() < 0.3)) {
      const paragraph = new Y.XmlElement('paragraph');
      paragraph.insert(0, [new Y.XmlText()]);
      fragment.insert(fragment.length, [paragraph]);
      bot.sentence = SENTENCES[Math.floor(Math.random() * SENTENCES.length)]!;
      bot.at = 0;
    }
    // Keep documents small: drop the oldest paragraph once there are many.
    if (fragment.length > 40) fragment.delete(0, 1);
    const paragraph = fragment.get(fragment.length - 1);
    const text = paragraph instanceof Y.XmlElement ? paragraph.get(0) : undefined;
    if (!(text instanceof Y.XmlText)) return;
    if (Math.random() < 0.05 && text.length > 0) {
      text.delete(text.length - 1, 1);
      return;
    }
    if (bot.at >= bot.sentence.length) {
      bot.sentence = SENTENCES[Math.floor(Math.random() * SENTENCES.length)]!;
      bot.at = 0;
    }
    text.insert(text.length, bot.sentence[bot.at++]!);
  });
}

interface Schedule {
  /** Online session length in ms: [min, max]. */
  online: [number, number];
  /** Time away in ms: [min, max]. */
  away: [number, number];
  /** Probability of typing while away. */
  offlineTyping: number;
}

const GROUP: Schedule = { online: [20_000, 60_000], away: [5_000, 45_000], offlineTyping: 0.5 };
/** Away longer than the relay's idle timeout (30 s), so the room is evicted and compacted. */
const SOLO: Schedule = { online: [30_000, 90_000], away: [40_000, 70_000], offlineTyping: 0 };

async function runBot(
  opts: Options,
  docId: string,
  name: string,
  schedule: Schedule,
): Promise<never> {
  const doc = new Y.Doc();
  const wsUrl = `${opts.relayUrl.replace(/^http/, 'ws')}/rooms/${docId}`;
  const provider = new SyncProvider(doc, docId, webSocketTransport(wsUrl), {
    token: () => fetchToken(opts, docId),
    connect: false,
  });
  provider.awareness.setLocalStateField('user', { name, color: '#6b8afd' });
  provider.on('error', (error) => log('warn', 'bot sync error', { bot: name, docId, ...error }));
  const bot = { sentence: '', at: 0 };
  for (;;) {
    provider.connect();
    const online = Date.now() + between(...schedule.online);
    while (Date.now() < online) {
      keystroke(doc, bot);
      await sleep(between(0.2, 1.8) * opts.typingMs);
    }
    provider.disconnect();
    // Away for a while: sometimes still typing offline, which the next handshake catches up.
    const away = Date.now() + between(...schedule.away);
    const typesOffline = Math.random() < schedule.offlineTyping;
    while (Date.now() < away) {
      if (typesOffline) keystroke(doc, bot);
      await sleep(typesOffline ? 4 * opts.typingMs : 1_000);
    }
  }
}

/** Every 30 to 90 s a client presents a forged room token and is refused (`unauthorized`). */
async function runIntruder(opts: Options): Promise<never> {
  const docId = 'demo-room-1';
  const wsUrl = `${opts.relayUrl.replace(/^http/, 'ws')}/rooms/${docId}`;
  for (;;) {
    await sleep(between(30_000, 90_000));
    const socket = new WebSocket(wsUrl);
    socket.binaryType = 'arraybuffer';
    socket.onopen = () =>
      socket.send(
        encodeMessage({
          type: MessageType.Hello,
          docId,
          token: 'forged.token',
          stateVector: Y.encodeStateVector(new Y.Doc()),
        }),
      );
    socket.onerror = () => undefined;
    await new Promise((resolve) => {
      socket.onclose = resolve;
      setTimeout(resolve, 5_000);
    });
    socket.close();
  }
}

function log(level: 'info' | 'warn', msg: string, fields: object = {}): void {
  console.log(JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields }));
}

const opts = options();
log('info', 'load generator starting', { ...opts });
const bots: Array<Promise<never>> = [];
for (let room = 1; room <= opts.rooms; room++) {
  for (let i = 1; i <= opts.botsPerRoom; i++) {
    bots.push(runBot(opts, `demo-room-${room}`, `bot-${room}-${i}`, GROUP));
    await sleep(200);
  }
}
bots.push(runBot(opts, 'demo-solo', 'visitor', SOLO));
if (opts.intruder) bots.push(runIntruder(opts));
await Promise.race(bots);
