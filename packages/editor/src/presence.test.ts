import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import {
  cleanPresenceName,
  fallbackName,
  hasValidCursor,
  isRelativePosition,
  listPeers,
  MAX_PRESENCE_NAME,
  PRESENCE_COLORS,
  PRESENCE_TIMEOUT_MS,
  presenceUser,
  readPresence,
  slotForClient,
  slotForColor,
} from './presence';

/** A relative position as Yjs writes it to JSON. */
const POSITION = { type: null, tname: null, item: { client: 1, clock: 0 }, assoc: 0 };

function awarenessFor(clientID: number): Awareness {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  return new Awareness(doc);
}

/** Copies every state of `from` into `to`, as the relay would. */
function relay(from: Awareness, to: Awareness) {
  applyAwarenessUpdate(to, encodeAwarenessUpdate(from, [...from.getStates().keys()]), 'relay');
}

const open: Awareness[] = [];
function track(awareness: Awareness) {
  open.push(awareness);
  return awareness;
}

afterEach(() => {
  for (const awareness of open.splice(0)) awareness.destroy();
  vi.useRealTimers();
});

describe('cleanPresenceName', () => {
  it('keeps ordinary names', () => {
    expect(cleanPresenceName('Mira')).toBe('Mira');
    expect(cleanPresenceName('  Ada   Lovelace ')).toBe('Ada Lovelace');
  });

  it('cuts long names to the limit in code points', () => {
    const long = '😀'.repeat(MAX_PRESENCE_NAME + 10);
    expect(Array.from(cleanPresenceName(long))).toHaveLength(MAX_PRESENCE_NAME);
  });

  it('removes control, bidi and zero-width characters', () => {
    expect(cleanPresenceName('Ev\u202Eil\u0007\u200B\nname')).toBe('Evil name');
    expect(cleanPresenceName('\u2066\u2069')).toBe('');
  });

  it('removes the Arabic letter mark and other invisible format characters', () => {
    expect(cleanPresenceName('Ad\u061Ca')).toBe('Ada');
    expect(cleanPresenceName('A\u00ADd\u180Ea\u2064')).toBe('Ada');
    // Tag characters can spell hidden text.
    expect(cleanPresenceName('Ada\u{E0041}\u{E0042}')).toBe('Ada');
  });

  it('rejects names that would look blank', () => {
    for (const blank of [
      '\u3164',
      '\u115F\u1160',
      '\uFFA0',
      '\u2800\u2800',
      '\u034F',
      '\uFE0F',
      '\u0301\u0301',
      '\u00A0\u2003\u3000',
      '\u061C\u200E',
    ]) {
      expect(cleanPresenceName(blank)).toBe('');
      expect(readPresence(9, { user: { name: blank } }).name).toBe('Guest 0009');
    }
  });

  it('keeps accents but shortens stacked marks and drops a leading one', () => {
    expect(cleanPresenceName('Zoe\u0308')).toBe('Zoe\u0308');
    expect(cleanPresenceName('Z\u0301\u0302\u0303\u0304\u0305oe')).toBe('Z\u0301\u0302oe');
    expect(cleanPresenceName('\u0301Ada')).toBe('Ada');
  });

  it('rejects values that are not strings', () => {
    expect(cleanPresenceName(42)).toBe('');
    expect(cleanPresenceName({ toString: () => 'x' })).toBe('');
    expect(cleanPresenceName(null)).toBe('');
  });
});

describe('cursor validation', () => {
  const doc = new Y.Doc();
  doc.getXmlFragment('content');

  it('accepts relative positions as Yjs writes them', () => {
    expect(isRelativePosition(POSITION, doc)).toBe(true);
    expect(
      isRelativePosition({ type: { client: 1, clock: 4 }, tname: null, item: null }, doc),
    ).toBe(true);
    expect(isRelativePosition({ type: null, tname: 'content', item: null, assoc: 0 }, doc)).toBe(
      true,
    );
    expect(hasValidCursor({ cursor: { anchor: POSITION, head: POSITION } }, doc)).toBe(true);
  });

  it('refuses anything resolving could throw on or that would create a type', () => {
    for (const bad of [
      null,
      7,
      'x',
      [],
      {},
      { item: null, type: null, tname: null },
      { item: { client: 'a', clock: 0 } },
      { item: { client: 1, clock: -1 } },
      { item: { client: 1, clock: 1.5 } },
      { item: { client: 1 } },
      { item: [1, 2] },
      { type: { client: 1, clock: Number.NaN } },
      { tname: 7 },
      // A root type the document does not have: resolving it would create it.
      { tname: 'unknown' },
      { ...POSITION, assoc: 'left' },
    ]) {
      expect(isRelativePosition(bad, doc)).toBe(false);
      expect(hasValidCursor({ cursor: { anchor: POSITION, head: bad } }, doc)).toBe(false);
    }
    expect(hasValidCursor({ cursor: 'here' })).toBe(false);
    expect(hasValidCursor(null)).toBe(false);
  });
});

describe('slotForColor', () => {
  it('maps palette colours of either theme to their slot', () => {
    expect(slotForColor(PRESENCE_COLORS.b)).toBe('b');
    expect(slotForColor('#F283B4')).toBe('b');
    expect(slotForColor('#6549cc')).toBe('c');
  });

  it('refuses anything else, including CSS that is not a colour', () => {
    expect(slotForColor('#123456')).toBeNull();
    expect(slotForColor('red')).toBeNull();
    expect(slotForColor('#6ea8ff; background: url(x)')).toBeNull();
    expect(slotForColor('url(javascript:alert(1))')).toBeNull();
    expect(slotForColor(7)).toBeNull();
  });
});

describe('readPresence', () => {
  it('reads a well-formed state', () => {
    const state = {
      user: presenceUser({ name: 'Mira', slot: 'b' }),
      cursor: { anchor: POSITION, head: { ...POSITION, assoc: -1 } },
    };
    expect(readPresence(5, state)).toEqual({ clientId: 5, name: 'Mira', slot: 'b', editing: true });
  });

  it('falls back to a guest name and a slot derived from the client id', () => {
    expect(readPresence(1873, null)).toEqual({
      clientId: 1873,
      name: fallbackName(1873),
      slot: slotForClient(1873),
      editing: false,
    });
    expect(fallbackName(1873)).toBe('Guest 1873');
    expect(readPresence(2, { user: { name: '   ', color: 'tomato' } }).name).toBe('Guest 0002');
    expect(readPresence(2, { user: 'Mallory' }).name).toBe('Guest 0002');
    expect(readPresence(2, { user: [] }).name).toBe('Guest 0002');
  });

  it('never passes markup through as anything but text', () => {
    const peer = readPresence(3, {
      user: { name: '<img src=x onerror=alert(1)>', color: '"><b>' },
    });
    expect(peer.name).toBe('<img src=x onerror=alert(1)>');
    expect(['a', 'b', 'c', 'd']).toContain(peer.slot);
  });

  it('treats a missing, half or malformed cursor as not editing', () => {
    expect(readPresence(1, { cursor: null }).editing).toBe(false);
    expect(readPresence(1, { cursor: { anchor: {} } }).editing).toBe(false);
    expect(readPresence(1, { cursor: { anchor: POSITION, head: 7 } }).editing).toBe(false);
  });
});

describe('presenceUser', () => {
  it('sends a cleaned name and the palette colour of the slot', () => {
    expect(presenceUser({ name: ' Tomas\u0000 ', slot: 'a' })).toEqual({
      name: 'Tomas',
      color: PRESENCE_COLORS.a,
    });
    expect(presenceUser({ name: '', slot: 'd' }).name).toBe('Guest');
  });
});

describe('listPeers', () => {
  it('lists other collaborators without the local state', () => {
    const local = track(awarenessFor(1));
    const mira = track(awarenessFor(2));
    local.setLocalStateField('user', presenceUser({ name: 'Me', slot: 'a' }));
    mira.setLocalStateField('user', presenceUser({ name: 'Mira', slot: 'b' }));
    relay(mira, local);
    expect(listPeers(local).map((peer) => peer.name)).toEqual(['Mira']);
  });

  it('drops a peer that stopped renewing its state', () => {
    vi.useFakeTimers();
    const local = track(awarenessFor(1));
    const mira = track(awarenessFor(2));
    mira.setLocalStateField('user', presenceUser({ name: 'Mira', slot: 'b' }));
    relay(mira, local);
    const meta = local.meta.get(2)!;
    expect(listPeers(local, meta.lastUpdated + 1_000)).toHaveLength(1);
    // Hidden even before the awareness timer runs (it can be throttled in a background tab).
    expect(listPeers(local, meta.lastUpdated + PRESENCE_TIMEOUT_MS)).toHaveLength(0);

    // Mira went silent long ago: the awareness timeout removes the state itself.
    local.meta.set(2, { ...meta, lastUpdated: meta.lastUpdated - PRESENCE_TIMEOUT_MS - 1 });
    vi.advanceTimersByTime(PRESENCE_TIMEOUT_MS / 10);
    expect(local.getStates().has(2)).toBe(false);
    expect(listPeers(local)).toEqual([]);
  });

  it('keeps a peer whose renewals keep arriving', () => {
    vi.useFakeTimers();
    const local = track(awarenessFor(1));
    const mira = track(awarenessFor(2));
    mira.setLocalStateField('user', presenceUser({ name: 'Mira', slot: 'b' }));
    relay(mira, local);
    // A renewal re-sends the same state; the relay forwards it with a bumped clock.
    mira.setLocalState(mira.getLocalState());
    relay(mira, local);
    vi.advanceTimersByTime(PRESENCE_TIMEOUT_MS / 10);
    expect(listPeers(local).map((peer) => peer.name)).toEqual(['Mira']);
  });
});
