import { SyncProvider, webSocketTransport } from '@mergeline/sync';
import * as Y from 'yjs';

/**
 * Demo load generator: bot clients typing into a few rooms so the observability dashboard has
 * something to show. Each bot is a real SyncProvider over a WebSocket. Bots type into the same
 * XML fragment the web editor uses, so opening `/d/<room>` in the app shows them typing, and they
 * go offline now and then, keep editing, and reconnect, which exercises the handshake. When every
 * bot of a room is away long enough the relay evicts and compacts the room.
 *
 * Environment: RELAY_URL (http://localhost:8787), LOADGEN_ROOMS (3), LOADGEN_BOTS_PER_ROOM (2),
 * LOADGEN_TYPING_MS (mean delay between keystrokes, 250), LOADGEN_ORIGIN (an origin the relay
 * allows, used to request demo room tokens; http://localhost:8080).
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

async function runBot(opts: Options, docId: string, name: string): Promise<never> {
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
    const online = Date.now() + between(20_000, 60_000);
    while (Date.now() < online) {
      keystroke(doc, bot);
      await sleep(between(0.2, 1.8) * opts.typingMs);
    }
    provider.disconnect();
    // Away for a while: sometimes still typing offline, which the next handshake catches up.
    const away = Date.now() + between(5_000, 45_000);
    const typesOffline = Math.random() < 0.5;
    while (Date.now() < away) {
      if (typesOffline) keystroke(doc, bot);
      await sleep(typesOffline ? 4 * opts.typingMs : 1_000);
    }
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
    bots.push(runBot(opts, `demo-room-${room}`, `bot-${room}-${i}`));
    await sleep(200);
  }
}
await Promise.race(bots);
