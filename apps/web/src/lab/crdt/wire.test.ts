import { existsSync } from 'node:fs';
import { initCrdt, WasmTextDoc } from '@mergeline/crdt-wasm';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  decodeUpdate,
  decodeVector,
  DeleteSet,
  deletesMissingFrom,
  deletesNewTo,
  hasMoreThan,
  insertsBeyond,
} from './wire';

const built = existsSync(
  new URL('../../../../../packages/crdt-wasm/dist/wasm/mergeline_crdt_bg.wasm', import.meta.url),
);

describe('state vectors', () => {
  it('decodes the tagged varint format', () => {
    // 0x02, two replicas: 1873 → 34, 300 → 1.
    const bytes = new Uint8Array([0x02, 0x02, 0xd1, 0x0e, 0x22, 0xac, 0x02, 0x01]);
    const vector = decodeVector(bytes);
    expect([...vector]).toEqual([
      [1873, 34],
      [300, 1],
    ]);
    expect(hasMoreThan(vector, new Map([[1873, 34]]))).toBe(true);
    expect(hasMoreThan(new Map([[1873, 2]]), vector)).toBe(false);
  });

  it('rejects malformed input', () => {
    expect(() => decodeVector(new Uint8Array([0x01, 0x00]))).toThrow();
    expect(() => decodeVector(new Uint8Array([0x02, 0x01, 0x80]))).toThrow();
    expect(() => decodeVector(new Uint8Array([0x02, 0x00, 0x00]))).toThrow();
  });
});

describe('updates', () => {
  // Replica 7 inserts "hi" at the start and deletes its first item.
  const update = [0x01, 0x01, 0x07, 0x01, 0x00, 0x00, 0x00, 0x02, 0x68, 0x69, 0x01, 0x00, 0x01];
  const bytes = new Uint8Array([...update, 0x00, 0x01]);

  it('reads the inserted and deleted ids', () => {
    expect(decodeUpdate(bytes)).toEqual({
      runs: [{ replica: 7, seq: 0, length: 2 }],
      deletes: [{ replica: 7, start: 0, length: 1 }],
    });
  });

  it('rejects malformed updates', () => {
    expect(() => decodeUpdate(new Uint8Array([0x02, 0x00, 0x00, 0x00]))).toThrow();
    expect(() => decodeUpdate(bytes.subarray(0, bytes.length - 1))).toThrow();
    expect(() => decodeUpdate(new Uint8Array([...bytes, 0x00]))).toThrow();
    // Replica index 3 of a one-entry table.
    expect(() => decodeUpdate(new Uint8Array([0x01, 0x01, 0x07, 0x01, 0x03]))).toThrow();
    // A run with no content.
    expect(() =>
      decodeUpdate(new Uint8Array([0x01, 0x01, 0x07, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00])),
    ).toThrow();
    // A run whose left origin is the previous item of the very first one.
    expect(() =>
      decodeUpdate(new Uint8Array([0x01, 0x01, 0x07, 0x01, 0x00, 0x00, 0x05, 0x01, 0x61, 0x00])),
    ).toThrow();
  });

  it('tells which ids are new to a document', () => {
    const summary = decodeUpdate(bytes);
    expect(insertsBeyond(summary, new Map())).toBe(true);
    expect(insertsBeyond(summary, new Map([[7, 2]]))).toBe(false);
    const deletes = new DeleteSet(summary.deletes);
    expect(deletes.has({ replica: 7, seq: 0 })).toBe(true);
    expect(deletes.has({ replica: 7, seq: 1 })).toBe(false);
    const item = (seq: number, deleted: boolean) => ({
      id: { replica: 7, seq },
      originLeft: null,
      originRight: null,
      deleted,
      content: 'h',
    });
    expect(deletesNewTo([item(0, false), item(1, false)], deletes)).toBe(true);
    expect(deletesNewTo([item(0, true), item(1, false)], deletes)).toBe(false);
    expect(deletesMissingFrom([item(0, true), item(1, true)], deletes)).toBe(true);
    expect(deletesMissingFrom([item(0, true), item(1, false)], deletes)).toBe(false);
  });
});

describe.skipIf(!built)('updates encoded by the CRDT', () => {
  beforeAll(async () => {
    await initCrdt();
  });

  it('decode to the same ids the document holds, with UTF-8 and raw UTF-16 content', () => {
    const doc = new WasmTextDoc(300);
    doc.insert(0, 'héllo wörld');
    doc.insertUnits(3, new Uint16Array([0xd800]));
    doc.delete(0, 2);
    doc.delete(5, 3);
    const summary = decodeUpdate(doc.encodeUpdateSince());
    const items = doc.items();
    expect(summary.runs.reduce((sum, run) => sum + run.length, 0)).toBe(items.length);
    const deletes = new DeleteSet(summary.deletes);
    for (const item of items) expect(deletes.has(item.id)).toBe(item.deleted);
    expect(deletesMissingFrom(items, deletes)).toBe(false);
    expect(deletesNewTo(items, deletes)).toBe(false);
    doc.destroy();
  });
});
