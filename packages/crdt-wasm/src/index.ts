/**
 * TypeScript wrapper around the Rust Fugue CRDT compiled to WebAssembly.
 *
 * Call {@link initCrdt} once, then create documents with `new WasmTextDoc()`. Positions
 * and lengths are UTF-16 code units, like JavaScript string indices.
 */

/** Identifier of one item (one UTF-16 code unit) of the text. */
export interface ItemId {
  readonly replica: number;
  readonly seq: number;
}

/** One item in document order, tombstones included, for inspectors. */
export interface CrdtItem {
  readonly id: ItemId;
  /** The item that was immediately left of this one when it was inserted. */
  readonly originLeft: ItemId | null;
  /** The item that was immediately right of this one when it was inserted. */
  readonly originRight: ItemId | null;
  readonly deleted: boolean;
  /** The UTF-16 code unit held by the item, as a one-unit string. */
  readonly content: string;
}

/** Receives every encoded update together with the origin it was applied with. */
export type UpdateListener = (update: Uint8Array, origin: unknown) => void;

/** Origin passed to listeners for changes made through this document's own methods. */
export const LOCAL_ORIGIN = 'local';

/** Text CRDT operations, shaped so an implementation can sit behind a document interface. */
export interface TextCrdt {
  readonly replica: number;
  /** Visible length in UTF-16 code units. */
  readonly length: number;
  /** Inserts `text` before offset `pos` (clamped to the length). */
  insert(pos: number, text: string): void;
  /** Deletes `len` units starting at `pos` (both clamped to the text). */
  delete(pos: number, len: number): void;
  text(): string;
  encodeStateVector(): Uint8Array;
  /** Everything a replica with `stateVector` is missing; the whole document when omitted. */
  encodeUpdateSince(stateVector?: Uint8Array): Uint8Array;
  /**
   * Applies an update from any replica; out-of-order parts wait for their dependencies.
   * Listeners receive only the part that was new, so re-delivered updates are silent.
   * Throws, changing nothing, when the update is malformed or conflicts with known items.
   */
  applyUpdate(update: Uint8Array, origin?: unknown): void;
  /** Subscribes to updates. Returns an unsubscribe function. */
  onUpdate(listener: UpdateListener): () => void;
  items(): CrdtItem[];
  /** Releases the resources held by the document; it cannot be used afterwards. */
  destroy(): void;
}

interface RawDoc {
  readonly replica: number;
  readonly length: number;
  readonly itemCount: number;
  readonly pendingCount: number;
  units(): Uint16Array;
  insertUnits(pos: number, units: Uint16Array): Uint8Array;
  delete(pos: number, len: number): Uint8Array;
  encodeStateVector(): Uint8Array;
  encodeUpdateSince(stateVector: Uint8Array): Uint8Array;
  applyUpdate(update: Uint8Array): Uint8Array;
  applyUpdateQuiet(update: Uint8Array): boolean;
  items(): Uint32Array;
  free(): void;
}

interface Exports {
  readonly memory?: { readonly buffer: ArrayBufferLike };
}

interface Bindings {
  WasmDoc: new (replica: number) => RawDoc;
  initSync(input: { module: ArrayBuffer | ArrayBufferView }): Exports;
  default(input?: { module_or_path: unknown }): Promise<Exports>;
}

/**
 * The JavaScript bindings module that wasm-bindgen writes (`dist/wasm/mergeline_crdt.js`), for
 * callers whose bundler imports it themselves.
 */
export type CrdtGlue = object;

interface NodeFs {
  readFile(path: URL): Promise<Uint8Array>;
}

/** Where the compiled module comes from: bytes, or a URL to fetch. */
export type WasmSource = ArrayBuffer | ArrayBufferView | URL | string;

const GLUE_URL = new URL('../dist/wasm/mergeline_crdt.js', import.meta.url);
const WASM_URL = new URL('../dist/wasm/mergeline_crdt_bg.wasm', import.meta.url);

const ITEM_STRIDE = 8;
const FLAG_DELETED = 1;
const FLAG_HAS_LEFT = 2;
const FLAG_HAS_RIGHT = 4;

let bindings: Bindings | undefined;
let exportsOf: Exports | undefined;
let loading: Promise<Bindings> | undefined;

function isNode(): boolean {
  const proc = (globalThis as { process?: { versions?: { node?: string } } }).process;
  return typeof proc?.versions?.node === 'string';
}

async function load(
  source: WasmSource | undefined,
  importGlue: (() => Promise<CrdtGlue>) | undefined,
): Promise<Bindings> {
  const glue = (
    importGlue ? await importGlue() : await import(/* @vite-ignore */ GLUE_URL.href)
  ) as Bindings;
  if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) {
    exportsOf = glue.initSync({ module: source });
  } else if (source === undefined && isNode()) {
    const specifier = 'node:fs/promises';
    const fs = (await import(/* @vite-ignore */ specifier)) as NodeFs;
    exportsOf = glue.initSync({ module: await fs.readFile(WASM_URL) });
  } else {
    exportsOf = await glue.default({ module_or_path: source ?? WASM_URL });
  }
  return glue;
}

/**
 * Loads and instantiates the WebAssembly module. Safe to call more than once; later calls
 * reuse the first instance.
 *
 * `importGlue` imports the wasm-bindgen bindings when a bundler has to see that import itself
 * (the default path is resolved at run time, which bundlers leave alone); `source` is then the
 * URL or bytes of the matching `.wasm` file.
 */
export async function initCrdt(
  source?: WasmSource,
  importGlue?: () => Promise<CrdtGlue>,
): Promise<void> {
  if (bindings) return;
  loading ??= load(source, importGlue);
  try {
    bindings = await loading;
  } catch (error) {
    loading = undefined;
    throw error;
  }
}

/**
 * Size of the module's linear memory in bytes. It only grows, so the growth over a run is a
 * high-water mark of what the documents needed. 0 before {@link initCrdt} has finished.
 */
export function crdtMemoryBytes(): number {
  return exportsOf?.memory?.buffer.byteLength ?? 0;
}

/** True once {@link initCrdt} has finished. */
export function isCrdtReady(): boolean {
  return bindings !== undefined;
}

/** A random 32-bit replica id. */
export function randomReplicaId(): number {
  return globalThis.crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;
}

function ensureBindings(): Bindings {
  if (!bindings) {
    throw new Error('The CRDT module is not loaded yet: await initCrdt() first.');
  }
  return bindings;
}

function readId(packed: Uint32Array, at: number): ItemId {
  return { replica: packed[at] ?? 0, seq: packed[at + 1] ?? 0 };
}

/** A replica of a text document backed by the WebAssembly CRDT. */
export class WasmTextDoc implements TextCrdt {
  readonly #raw: RawDoc;
  readonly #listeners = new Set<UpdateListener>();
  #destroyed = false;

  constructor(replica: number = randomReplicaId()) {
    if (!Number.isInteger(replica) || replica < 0 || replica > 0xffff_ffff) {
      throw new RangeError(`Replica id must be a 32-bit unsigned integer, got ${replica}.`);
    }
    this.#raw = new (ensureBindings().WasmDoc)(replica);
  }

  get replica(): number {
    return this.#live().replica;
  }

  get length(): number {
    return this.#live().length;
  }

  /** Number of items including tombstones. */
  get itemCount(): number {
    return this.#live().itemCount;
  }

  /** Number of buffered update parts waiting for missing dependencies. */
  get pendingCount(): number {
    return this.#live().pendingCount;
  }

  insert(pos: number, text: string): void {
    this.insertUnits(pos, toUnits(text));
  }

  /** Inserts raw UTF-16 code units, so unpaired surrogates are kept as they are. */
  insertUnits(pos: number, units: Uint16Array): void {
    this.#emit(this.#live().insertUnits(toIndex(pos), units), LOCAL_ORIGIN);
  }

  /** The visible text as raw UTF-16 code units. */
  units(): Uint16Array {
    return this.#live().units();
  }

  delete(pos: number, len: number): void {
    this.#emit(this.#live().delete(toIndex(pos), toIndex(len)), LOCAL_ORIGIN);
  }

  text(): string {
    return fromUnits(this.#live().units());
  }

  encodeStateVector(): Uint8Array {
    return this.#live().encodeStateVector();
  }

  encodeUpdateSince(stateVector: Uint8Array = new Uint8Array()): Uint8Array {
    return this.#live().encodeUpdateSince(stateVector);
  }

  applyUpdate(update: Uint8Array, origin: unknown = 'remote'): void {
    const raw = this.#live();
    if (this.#listeners.size === 0) {
      raw.applyUpdateQuiet(update);
      return;
    }
    this.#emit(raw.applyUpdate(update), origin);
  }

  onUpdate(listener: UpdateListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  items(): CrdtItem[] {
    const packed = this.#live().items();
    const out: CrdtItem[] = [];
    for (let at = 0; at < packed.length; at += ITEM_STRIDE) {
      const flags = packed[at + 6] ?? 0;
      out.push({
        id: readId(packed, at),
        originLeft: flags & FLAG_HAS_LEFT ? readId(packed, at + 2) : null,
        originRight: flags & FLAG_HAS_RIGHT ? readId(packed, at + 4) : null,
        deleted: (flags & FLAG_DELETED) !== 0,
        content: String.fromCharCode(packed[at + 7] ?? 0),
      });
    }
    return out;
  }

  /** Releases the WebAssembly memory held by this document. */
  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#listeners.clear();
    this.#raw.free();
  }

  #live(): RawDoc {
    if (this.#destroyed) throw new Error('The document has been destroyed.');
    return this.#raw;
  }

  #emit(update: Uint8Array, origin: unknown): void {
    if (update.length === 0) return;
    for (const listener of [...this.#listeners]) listener(update, origin);
  }
}

function toIndex(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.floor(value), 0xffff_ffff);
}

function toUnits(text: string): Uint16Array {
  const units = new Uint16Array(text.length);
  for (let i = 0; i < text.length; i++) units[i] = text.charCodeAt(i);
  return units;
}

const DECODE_CHUNK = 0x2000;

function fromUnits(units: Uint16Array): string {
  let out = '';
  for (let i = 0; i < units.length; i += DECODE_CHUNK) {
    out += String.fromCharCode(...units.subarray(i, i + DECODE_CHUNK));
  }
  return out;
}
