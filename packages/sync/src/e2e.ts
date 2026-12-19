import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { PROTOCOL_VERSION, ProtocolError } from './protocol.js';

/**
 * End-to-end encryption of a document (see docs/adr/0005-end-to-end-encryption.md).
 *
 * A document secret (32 random bytes, carried in the share link's fragment) is expanded with
 * HKDF-SHA-256 into a non-extractable AES-GCM-256 content key, an access proof the relay checks,
 * and a short fingerprint. Every payload is sealed into an envelope:
 *
 *   version (1 byte) · kind (1 byte) · epoch (varuint) · nonce (12 bytes) · ciphertext ‖ tag
 *
 * whose additional authenticated data binds it to the document, the protocol version, the kind,
 * the key epoch and, depending on the kind, the snapshot's sequence number or the presence
 * entry's client id and clock.
 */

export const ENVELOPE_VERSION = 1;
export const SECRET_BYTES = 32;
export const NONCE_BYTES = 12;
export const TAG_BYTES = 16;
export const PROOF_BYTES = 32;
/**
 * Envelopes one {@link DocumentCipher} seals at most. Random 96-bit nonces keep the chance of a
 * repeat below 2^-32 only up to 2^32 encryptions under one key (NIST SP 800-38D, section 8.3);
 * this bounds what one session contributes. The aggregate over every client of a key epoch is
 * bounded by rotating the key (see ADR 0005).
 */
export const MAX_SEALS_PER_KEY = 2 ** 32;
/** Bytes of an envelope around an empty plaintext with a one-byte epoch. */
export const MIN_ENVELOPE_BYTES = 3 + NONCE_BYTES + TAG_BYTES;

export const SealedKind = {
  Update: 1,
  Snapshot: 2,
  Awareness: 3,
} as const;
export type SealedKind = (typeof SealedKind)[keyof typeof SealedKind];

/** What an envelope is bound to, besides its document. */
export type SealContext =
  | { kind: typeof SealedKind.Update; epoch: number }
  | { kind: typeof SealedKind.Snapshot; epoch: number; uptoSeq: number }
  | { kind: typeof SealedKind.Awareness; epoch: number; clientId: number; clock: number };

export interface EnvelopeHeader {
  kind: SealedKind;
  epoch: number;
  nonce: Uint8Array;
  /** Ciphertext followed by the 16-byte tag. */
  sealed: Uint8Array;
}

/** An envelope that does not open: wrong key, other document or context, or tampered bytes. */
export class DecryptError extends Error {
  constructor(message = 'envelope does not decrypt') {
    super(message);
    this.name = 'DecryptError';
  }
}

/**
 * Reads an envelope's clear header without decrypting it. The relay uses it to refuse anything
 * that is not a well-formed envelope of the expected kind and epoch.
 */
export function readEnvelope(bytes: Uint8Array): EnvelopeHeader {
  if (bytes.length < MIN_ENVELOPE_BYTES) throw new ProtocolError('envelope too short');
  if (bytes[0] !== ENVELOPE_VERSION) {
    throw new ProtocolError(`unknown envelope version ${bytes[0]}`);
  }
  const kind = bytes[1]!;
  if (kind !== SealedKind.Update && kind !== SealedKind.Snapshot && kind !== SealedKind.Awareness) {
    throw new ProtocolError(`unknown envelope kind ${kind}`);
  }
  const decoder = decoding.createDecoder(bytes);
  decoder.pos = 2;
  let epoch: number;
  try {
    epoch = decoding.readVarUint(decoder);
  } catch {
    throw new ProtocolError('malformed envelope epoch');
  }
  if (!Number.isSafeInteger(epoch)) throw new ProtocolError('envelope epoch out of range');
  if (bytes.length - decoder.pos < NONCE_BYTES + TAG_BYTES) {
    throw new ProtocolError('envelope too short');
  }
  const nonce = bytes.subarray(decoder.pos, decoder.pos + NONCE_BYTES);
  const sealed = bytes.subarray(decoder.pos + NONCE_BYTES);
  return { kind, epoch, nonce, sealed };
}

const utf8 = new TextEncoder();
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/** WebCrypto types, spelled so that they resolve with the DOM library and with Node's. */
type Subtle = typeof globalThis.crypto.subtle;
type CryptoKey = Awaited<ReturnType<Subtle['deriveKey']>>;

function subtle(): Subtle {
  const api = (globalThis as { crypto?: typeof globalThis.crypto }).crypto;
  if (!api?.subtle) {
    throw new Error('WebCrypto is not available (end-to-end encryption needs a secure context)');
  }
  return api.subtle;
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

/** A fresh document secret. */
export function generateSecret(): Uint8Array<ArrayBuffer> {
  return randomBytes(SECRET_BYTES);
}

/** base64url without padding: the 43 characters after `#k=` in a share link. */
export function encodeSecret(secret: Uint8Array): string {
  if (secret.length !== SECRET_BYTES) throw new RangeError('a document secret is 32 bytes');
  return toBase64Url(secret);
}

/** Parses the `#k=` value of a share link; `undefined` unless it is exactly one secret. */
export function decodeSecret(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]{43}$/.test(text)) return undefined;
  const bytes = fromBase64Url(text);
  // The last character carries padding bits that must be zero in the canonical encoding.
  return bytes?.length === SECRET_BYTES && toBase64Url(bytes) === text ? bytes : undefined;
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return undefined;
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/');
  try {
    const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return undefined;
  }
}

/** SHA-256 of an access proof: what the relay stores and compares. */
export function proofVerifier(proof: Uint8Array): Promise<Uint8Array> {
  return sha256(proof);
}

export async function sha256(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await subtle().digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
}

/** Compares two byte strings in time independent of where they differ. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

const INFO = {
  content: 'mergeline e2e v1 content key',
  proof: 'mergeline e2e v1 access proof',
  fingerprint: 'mergeline e2e v1 fingerprint',
} as const;

/** One decrypted update with the sender binding that travelled inside it. */
export interface OpenedUpdate {
  /** Random per-session id of the provider that sealed it, as hex. */
  sender: string;
  counter: number;
  update: Uint8Array;
}

interface AwarenessEntryText {
  clientId: number;
  clock: number;
  json: string;
}

/**
 * The keys of one document secret. Create with {@link DocumentCipher.create}; the content key is
 * non-extractable, and the secret itself is not kept.
 */
export class DocumentCipher {
  readonly #key: CryptoKey;
  readonly #maxSeals: number;
  #seals = 0;

  private constructor(
    readonly docId: string,
    /** Shown to the relay in SealedHello. */
    readonly proof: Uint8Array,
    /** SHA-256 of the proof: what the relay stores. */
    readonly verifier: Uint8Array,
    /** 48 bits as three groups of four hex digits, e.g. `3A9F 61C2 0B7E`. */
    readonly fingerprint: string,
    key: CryptoKey,
    maxSeals: number,
  ) {
    this.#key = key;
    this.#maxSeals = maxSeals;
  }

  /** Envelopes sealed with this instance so far. */
  get seals(): number {
    return this.#seals;
  }

  static async create(
    docId: string,
    secret: Uint8Array,
    options: { maxSeals?: number } = {},
  ): Promise<DocumentCipher> {
    if (secret.length !== SECRET_BYTES) throw new RangeError('a document secret is 32 bytes');
    const api = subtle();
    const base = await api.importKey('raw', secret as Uint8Array<ArrayBuffer>, 'HKDF', false, [
      'deriveKey',
      'deriveBits',
    ]);
    const params = (info: string) => ({
      name: 'HKDF',
      hash: 'SHA-256',
      salt: utf8.encode(docId),
      info: utf8.encode(info),
    });
    const key = await api.deriveKey(
      params(INFO.content),
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
    const proof = new Uint8Array(await api.deriveBits(params(INFO.proof), base, PROOF_BYTES * 8));
    const print = new Uint8Array(await api.deriveBits(params(INFO.fingerprint), base, 48));
    const digits = [...print].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    const fingerprint = digits.toUpperCase().match(/.{4}/g)!.join(' ');
    return new DocumentCipher(
      docId,
      proof,
      await proofVerifier(proof),
      fingerprint,
      key,
      options.maxSeals ?? MAX_SEALS_PER_KEY,
    );
  }

  /** Encrypts `plaintext` into an envelope bound to this document and `context`. */
  async seal(context: SealContext, plaintext: Uint8Array): Promise<Uint8Array> {
    if (this.#seals >= this.#maxSeals) {
      throw new RangeError('this key has sealed its limit of envelopes: rotate the key');
    }
    this.#seals++;
    const nonce = randomBytes(NONCE_BYTES);
    const sealed = new Uint8Array(
      await subtle().encrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: this.#aad(context), tagLength: 128 },
        this.#key,
        plaintext as Uint8Array<ArrayBuffer>,
      ),
    );
    const encoder = encoding.createEncoder();
    encoding.writeUint8(encoder, ENVELOPE_VERSION);
    encoding.writeUint8(encoder, context.kind);
    encoding.writeVarUint(encoder, context.epoch);
    encoding.writeUint8Array(encoder, nonce);
    encoding.writeUint8Array(encoder, sealed);
    return encoding.toUint8Array(encoder);
  }

  /**
   * Decrypts an envelope that must have been sealed for exactly `context` with this key. Throws
   * {@link DecryptError} otherwise, without saying which part did not match.
   */
  async open(context: SealContext, envelope: Uint8Array): Promise<Uint8Array> {
    let header: EnvelopeHeader;
    try {
      header = readEnvelope(envelope);
    } catch {
      throw new DecryptError('not an envelope');
    }
    if (header.kind !== context.kind || header.epoch !== context.epoch) {
      throw new DecryptError('envelope is for another kind or key epoch');
    }
    try {
      return new Uint8Array(
        await subtle().decrypt(
          {
            name: 'AES-GCM',
            iv: header.nonce as Uint8Array<ArrayBuffer>,
            additionalData: this.#aad(context),
            tagLength: 128,
          },
          this.#key,
          header.sealed as Uint8Array<ArrayBuffer>,
        ),
      );
    } catch {
      throw new DecryptError();
    }
  }

  /** Seals a Yjs update together with its sender binding. */
  sealUpdate(
    epoch: number,
    sender: Uint8Array,
    counter: number,
    update: Uint8Array,
  ): Promise<Uint8Array> {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint8Array(encoder, sender);
    encoding.writeVarUint(encoder, counter);
    encoding.writeVarUint8Array(encoder, update);
    return this.seal({ kind: SealedKind.Update, epoch }, encoding.toUint8Array(encoder));
  }

  async openUpdate(epoch: number, envelope: Uint8Array): Promise<OpenedUpdate> {
    const plain = await this.open({ kind: SealedKind.Update, epoch }, envelope);
    try {
      const decoder = decoding.createDecoder(plain);
      const sender = decoding.readVarUint8Array(decoder);
      const counter = decoding.readVarUint(decoder);
      const update = decoding.readVarUint8Array(decoder);
      if (decoding.hasContent(decoder)) throw new Error('trailing bytes');
      return { sender: hex(sender), counter, update };
    } catch {
      throw new DecryptError('malformed update plaintext');
    }
  }

  /** Seals a snapshot of the whole document that covers every update up to `uptoSeq`. */
  sealSnapshot(epoch: number, uptoSeq: number, update: Uint8Array): Promise<Uint8Array> {
    return this.seal({ kind: SealedKind.Snapshot, epoch, uptoSeq }, update);
  }

  openSnapshot(epoch: number, uptoSeq: number, envelope: Uint8Array): Promise<Uint8Array> {
    return this.open({ kind: SealedKind.Snapshot, epoch, uptoSeq }, envelope);
  }

  /**
   * Seals every state of a y-protocols awareness update: a state becomes `{"e": "<envelope>"}`
   * bound to its client id and clock; a withdrawal (`null`) stays `null`.
   */
  async sealAwareness(epoch: number, update: Uint8Array): Promise<Uint8Array> {
    const sealed: AwarenessEntryText[] = [];
    for (const { clientId, clock, json } of readAwareness(update)) {
      if (json === 'null') {
        sealed.push({ clientId, clock, json });
        continue;
      }
      const envelope = await this.seal(
        { kind: SealedKind.Awareness, epoch, clientId, clock },
        utf8.encode(json),
      );
      sealed.push({ clientId, clock, json: JSON.stringify({ e: toBase64Url(envelope) }) });
    }
    return writeAwareness(sealed);
  }

  /**
   * Opens a sealed awareness update. Entries that do not decrypt (or are not sealed) are left
   * out, so a forged or replayed state never reaches the page.
   */
  async openAwareness(
    epoch: number,
    update: Uint8Array,
  ): Promise<{ update: Uint8Array; dropped: number }> {
    const entries = readAwareness(update);
    const kept: AwarenessEntryText[] = [];
    for (const { clientId, clock, json } of entries) {
      if (json === 'null') {
        kept.push({ clientId, clock, json });
        continue;
      }
      try {
        const envelope = sealedAwarenessEnvelope(json);
        if (!envelope) continue;
        const plain = await this.open(
          { kind: SealedKind.Awareness, epoch, clientId, clock },
          envelope,
        );
        const text = strictUtf8.decode(plain);
        const state: unknown = JSON.parse(text);
        if (state === null || typeof state !== 'object' || Array.isArray(state)) continue;
        kept.push({ clientId, clock, json: text });
      } catch {
        // Left out.
      }
    }
    return { update: writeAwareness(kept), dropped: entries.length - kept.length };
  }

  #aad(context: SealContext): Uint8Array<ArrayBuffer> {
    const encoder = encoding.createEncoder();
    encoding.writeVarString(encoder, 'mergeline-e2e');
    encoding.writeUint8(encoder, ENVELOPE_VERSION);
    encoding.writeUint8(encoder, PROTOCOL_VERSION);
    encoding.writeVarString(encoder, this.docId);
    encoding.writeUint8(encoder, context.kind);
    encoding.writeVarUint(encoder, context.epoch);
    if (context.kind === SealedKind.Snapshot) {
      encoding.writeVarUint(encoder, context.uptoSeq);
    } else if (context.kind === SealedKind.Awareness) {
      encoding.writeVarUint(encoder, context.clientId);
      encoding.writeVarUint(encoder, context.clock);
    }
    return encoding.toUint8Array(encoder) as Uint8Array<ArrayBuffer>;
  }
}

/** A random sender id for {@link DocumentCipher.sealUpdate}. */
export function newSenderId(): Uint8Array {
  return randomBytes(16);
}

/** The envelope inside a sealed presence state's JSON, or `undefined` if it is anything else. */
export function sealedAwarenessEnvelope(json: string): Uint8Array | undefined {
  let state: unknown;
  try {
    state = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (state === null || typeof state !== 'object' || Array.isArray(state)) return undefined;
  const value = (state as { e?: unknown }).e;
  if (Object.keys(state).length !== 1 || typeof value !== 'string') return undefined;
  const envelope = fromBase64Url(value);
  if (!envelope) return undefined;
  try {
    if (readEnvelope(envelope).kind !== SealedKind.Awareness) return undefined;
  } catch {
    return undefined;
  }
  return envelope;
}

function readAwareness(update: Uint8Array): AwarenessEntryText[] {
  const decoder = decoding.createDecoder(update);
  const count = decoding.readVarUint(decoder);
  const entries: AwarenessEntryText[] = [];
  for (let i = 0; i < count; i++) {
    entries.push({
      clientId: decoding.readVarUint(decoder),
      clock: decoding.readVarUint(decoder),
      json: decoding.readVarString(decoder),
    });
  }
  return entries;
}

function writeAwareness(entries: readonly AwarenessEntryText[]): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, entries.length);
  for (const { clientId, clock, json } of entries) {
    encoding.writeVarUint(encoder, clientId);
    encoding.writeVarUint(encoder, clock);
    encoding.writeVarString(encoder, json);
  }
  return encoding.toUint8Array(encoder);
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
