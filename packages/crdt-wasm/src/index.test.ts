import { existsSync } from 'node:fs';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WasmTextDoc, crdtMemoryBytes, initCrdt, isCrdtReady } from './index';

const built = existsSync(new URL('../dist/wasm/mergeline_crdt_bg.wasm', import.meta.url));
const required = process.env.MERGELINE_REQUIRE_WASM === '1';

describe('crdt-wasm build', () => {
  it.runIf(required)('is present when the Rust job requires it', () => {
    expect(built).toBe(true);
  });
});

/** Small deterministic generator so failures replay. */
function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x1_0000_0000;
  };
}

describe.skipIf(!built)('WasmTextDoc', () => {
  const live: WasmTextDoc[] = [];
  /** Creates a document that is destroyed after the test. */
  const make = (replica: number): WasmTextDoc => {
    const doc = new WasmTextDoc(replica);
    live.push(doc);
    return doc;
  };

  beforeAll(async () => {
    await initCrdt();
    await initCrdt();
  });

  afterEach(() => {
    for (const doc of live.splice(0)) doc.destroy();
  });

  it('reports the size of linear memory, which only grows', () => {
    const before = crdtMemoryBytes();
    expect(before).toBeGreaterThan(0);
    const doc = make(77);
    doc.insert(0, 'x'.repeat(200_000));
    expect(crdtMemoryBytes()).toBeGreaterThanOrEqual(before);
  });

  it('loads once and edits like a string', () => {
    expect(isCrdtReady()).toBe(true);
    const doc = make(1);
    doc.insert(0, 'hello world');
    doc.delete(5, 6);
    doc.insert(5, ', wasm 👋');
    expect(doc.text()).toBe('hello, wasm 👋');
    expect(doc.length).toBe('hello, wasm 👋'.length);
    doc.destroy();
    expect(() => doc.text()).toThrow(/destroyed/);
  });

  it('emits local updates and skips no-op edits', () => {
    const doc = make(1);
    const seen: unknown[] = [];
    const off = doc.onUpdate((update, origin) => {
      expect(update.length).toBeGreaterThan(0);
      seen.push(origin);
    });
    doc.insert(0, 'abc');
    doc.insert(1, '');
    doc.delete(10, 3);
    doc.delete(0, 1);
    off();
    doc.insert(0, 'z');
    expect(seen).toEqual(['local', 'local']);
  });

  it('syncs with state vectors and exposes items for inspection', () => {
    const a = make(1);
    const b = make(2);
    a.insert(0, 'ab');
    b.applyUpdate(a.encodeUpdateSince(b.encodeStateVector()));
    b.insert(1, 'X');
    b.delete(0, 1);
    a.applyUpdate(b.encodeUpdateSince(a.encodeStateVector()));
    expect(a.text()).toBe('Xb');
    expect(a.items()).toEqual([
      {
        id: { replica: 1, seq: 0 },
        originLeft: null,
        originRight: null,
        deleted: true,
        content: 'a',
      },
      {
        id: { replica: 2, seq: 0 },
        originLeft: { replica: 1, seq: 0 },
        originRight: { replica: 1, seq: 1 },
        deleted: false,
        content: 'X',
      },
      {
        id: { replica: 1, seq: 1 },
        originLeft: { replica: 1, seq: 0 },
        originRight: null,
        deleted: false,
        content: 'b',
      },
    ]);
  });

  it('emits only newly accepted changes, so forwarding loops stop', () => {
    const a = make(1);
    const b = make(2);
    const seen: string[] = [];
    // Each document forwards whatever it accepts to the other one.
    a.onUpdate((update, origin) => {
      seen.push(`a:${String(origin)}`);
      if (origin !== 'b') b.applyUpdate(update, 'a');
    });
    b.onUpdate((update, origin) => {
      seen.push(`b:${String(origin)}`);
      a.applyUpdate(update, 'b');
    });
    a.insert(0, 'hi');
    expect(b.text()).toBe('hi');
    expect(seen).toEqual(['a:local', 'b:a']);
    const again = a.encodeUpdateSince();
    seen.length = 0;
    b.applyUpdate(again, 'replay');
    expect(seen).toEqual([]);
  });

  it('keeps raw UTF-16 code units, including split surrogate pairs', () => {
    const a = make(1);
    const b = make(2);
    a.onUpdate((update) => b.applyUpdate(update));
    a.insert(0, 'x\u{1d11e}y');
    a.insertUnits(2, new Uint16Array([0x7c]));
    a.insertUnits(0, new Uint16Array([0xd800]));
    const expected = new Uint16Array([0xd800, 0x78, 0xd834, 0x7c, 0xdd1e, 0x79]);
    expect(b.units()).toEqual(expected);
    expect(b.text()).toBe(String.fromCharCode(...expected));
  });

  it('rejects conflicting updates without changing the document', () => {
    const a = make(1);
    const forger = make(1);
    const b = make(2);
    b.applyUpdate(a.encodeUpdateSince());
    a.insert(0, 'real');
    forger.insert(0, 'fake');
    b.applyUpdate(a.encodeUpdateSince());
    expect(() => b.applyUpdate(forger.encodeUpdateSince())).toThrow(/conflicts/);
    expect(b.text()).toBe('real');
  });

  it('rejects malformed updates without corrupting the document', () => {
    const doc = make(1);
    doc.insert(0, 'safe');
    expect(() => doc.applyUpdate(new Uint8Array([9, 9, 9]))).toThrow();
    expect(doc.text()).toBe('safe');
    expect(() => make(-1)).toThrow(RangeError);
  });

  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    'three replicas converge under random ops and delivery (seed %i)',
    (seed) => {
      const random = rng(seed);
      const docs = [make(10), make(20), make(30)];
      const inboxes: Uint8Array[][] = [[], [], []];
      docs.forEach((doc, i) =>
        doc.onUpdate((update, origin) => {
          if (origin !== 'local') return;
          inboxes.forEach((inbox, j) => {
            if (j !== i) inbox.push(update);
          });
        }),
      );
      for (let step = 0; step < 400; step++) {
        const i = Math.floor(random() * docs.length);
        const doc = docs[i]!;
        const inbox = inboxes[i]!;
        const roll = random();
        if (roll < 0.45) {
          const text = 'abcde'.slice(0, 1 + Math.floor(random() * 3));
          doc.insert(Math.floor(random() * (doc.length + 1)), text);
        } else if (roll < 0.65 && doc.length > 0) {
          doc.delete(Math.floor(random() * doc.length), 1 + Math.floor(random() * 3));
        } else if (inbox.length > 0) {
          // Deliver a random message out of order; sometimes keep it for a duplicate.
          const k = Math.floor(random() * inbox.length);
          const message = inbox[k]!;
          if (random() < 0.8) inbox.splice(k, 1);
          doc.applyUpdate(message);
        }
      }
      docs.forEach((doc, i) => {
        for (const message of inboxes[i]!.reverse()) doc.applyUpdate(message);
      });
      const [first, ...rest] = docs;
      for (const doc of rest) {
        expect(doc.text()).toBe(first!.text());
        expect(doc.items()).toEqual(first!.items());
        expect(doc.pendingCount).toBe(0);
      }
    },
  );
});
