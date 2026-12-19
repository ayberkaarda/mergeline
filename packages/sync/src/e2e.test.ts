import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  DecryptError,
  DocumentCipher,
  NONCE_BYTES,
  SealedKind,
  constantTimeEqual,
  decodeSecret,
  encodeSecret,
  generateSecret,
  newSenderId,
  readEnvelope,
  sealedAwarenessEnvelope,
} from './e2e.js';
import { ProtocolError } from './protocol.js';

const text = (value: string) => new TextEncoder().encode(value);
const update = { kind: SealedKind.Update, epoch: 0 } as const;

describe('document secrets', () => {
  it('round-trips through the 43-character link form', () => {
    const secret = generateSecret();
    const encoded = encodeSecret(secret);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(decodeSecret(encoded)).toEqual(secret);
  });

  it('refuses anything that is not exactly one canonical secret', () => {
    const encoded = encodeSecret(generateSecret());
    expect(decodeSecret(encoded.slice(1))).toBeUndefined();
    expect(decodeSecret(`${encoded}A`)).toBeUndefined();
    expect(decodeSecret(`${encoded.slice(0, 42)}+`)).toBeUndefined();
    expect(decodeSecret('')).toBeUndefined();
    // The last character's low bits are padding: a non-canonical variant is refused.
    const last = encoded.at(-1)!;
    const variant = 'AEIMQUYcgkosw048'.includes(last) ? 'B' : 'A';
    expect(decodeSecret(`${encoded.slice(0, 42)}${variant}`)).toBeUndefined();
  });

  it('derives a stable fingerprint and proof per document', async () => {
    const secret = generateSecret();
    const a = await DocumentCipher.create('doc-a', secret);
    const again = await DocumentCipher.create('doc-a', secret);
    const other = await DocumentCipher.create('doc-b', secret);
    expect(a.fingerprint).toMatch(/^[0-9A-F]{4} [0-9A-F]{4} [0-9A-F]{4}$/);
    expect(again.fingerprint).toBe(a.fingerprint);
    expect(a.proof).toEqual(again.proof);
    expect(a.proof).toHaveLength(32);
    // The document id is the HKDF salt: the same secret under another id is a different key.
    expect(constantTimeEqual(other.proof, a.proof)).toBe(false);
    expect(a.verifier).not.toEqual(a.proof);
  });
});

describe('envelopes', () => {
  it('round-trips a payload', async () => {
    const cipher = await DocumentCipher.create('doc', generateSecret());
    const envelope = await cipher.seal(update, text('hello'));
    expect(new TextDecoder().decode(await cipher.open(update, envelope))).toBe('hello');
    const header = readEnvelope(envelope);
    expect(header).toMatchObject({ kind: SealedKind.Update, epoch: 0 });
    expect(header.nonce).toHaveLength(NONCE_BYTES);
  });

  it('stops sealing once a key reaches its usage limit', async () => {
    const cipher = await DocumentCipher.create('doc', generateSecret(), { maxSeals: 3 });
    for (let i = 0; i < 3; i++) await cipher.seal(update, text('x'));
    expect(cipher.seals).toBe(3);
    await expect(cipher.seal(update, text('x'))).rejects.toThrow(/rotate the key/);
    // Opening is not limited: the document stays readable.
    const reader = await DocumentCipher.create('doc', generateSecret());
    expect(reader.seals).toBe(0);
  });

  it('never reuses a nonce in a sample and never carries the plaintext', async () => {
    const cipher = await DocumentCipher.create('doc', generateSecret());
    const nonces = new Set<string>();
    for (let i = 0; i < 500; i++) {
      const envelope = await cipher.seal(update, text('same plaintext marker'));
      nonces.add(Buffer.from(readEnvelope(envelope).nonce).toString('hex'));
      expect(Buffer.from(envelope).includes('marker')).toBe(false);
    }
    expect(nonces.size).toBe(500);
  });

  it('refuses an envelope from another document, kind or epoch', async () => {
    const secret = generateSecret();
    const cipher = await DocumentCipher.create('doc-a', secret);
    const elsewhere = await DocumentCipher.create('doc-b', secret);
    const envelope = await cipher.seal(update, text('x'));
    await expect(elsewhere.open(update, envelope)).rejects.toBeInstanceOf(DecryptError);
    await expect(
      cipher.open({ kind: SealedKind.Snapshot, epoch: 0, uptoSeq: 0 }, envelope),
    ).rejects.toBeInstanceOf(DecryptError);
    await expect(cipher.open({ ...update, epoch: 1 }, envelope)).rejects.toBeInstanceOf(
      DecryptError,
    );
  });

  it('refuses a snapshot moved to another sequence number', async () => {
    const cipher = await DocumentCipher.create('doc', generateSecret());
    const envelope = await cipher.sealSnapshot(0, 10, text('state'));
    expect(await cipher.openSnapshot(0, 10, envelope)).toEqual(text('state'));
    await expect(cipher.openSnapshot(0, 11, envelope)).rejects.toBeInstanceOf(DecryptError);
  });

  it('refuses every tampered byte', async () => {
    const cipher = await DocumentCipher.create('doc', generateSecret());
    const envelope = await cipher.seal(update, text('tamper me'));
    for (let i = 0; i < envelope.length; i++) {
      const tampered = envelope.slice();
      tampered[i]! ^= 0x01;
      await expect(cipher.open(update, tampered)).rejects.toBeInstanceOf(DecryptError);
    }
    await expect(cipher.open(update, envelope.subarray(0, -1))).rejects.toBeInstanceOf(
      DecryptError,
    );
  });

  it('refuses the wrong key', async () => {
    const cipher = await DocumentCipher.create('doc', generateSecret());
    const wrong = await DocumentCipher.create('doc', generateSecret());
    const envelope = await cipher.seal(update, text('secret'));
    await expect(wrong.open(update, envelope)).rejects.toBeInstanceOf(DecryptError);
    expect(wrong.fingerprint).not.toBe(cipher.fingerprint);
  });

  it('carries the sender binding of an update inside the ciphertext', async () => {
    const cipher = await DocumentCipher.create('doc', generateSecret());
    const sender = newSenderId();
    const envelope = await cipher.sealUpdate(3, sender, 7, Uint8Array.of(1, 2, 3));
    const opened = await cipher.openUpdate(3, envelope);
    expect(opened.counter).toBe(7);
    expect(opened.sender).toBe(Buffer.from(sender).toString('hex'));
    expect(opened.update).toEqual(Uint8Array.of(1, 2, 3));
    expect(Buffer.from(envelope).includes(Buffer.from(sender))).toBe(false);
  });

  it('reads headers strictly', () => {
    expect(() => readEnvelope(new Uint8Array(10))).toThrow(ProtocolError);
    const bad = new Uint8Array(40);
    bad[0] = 9;
    expect(() => readEnvelope(bad)).toThrow(/version/);
    bad[0] = 1;
    bad[1] = 7;
    expect(() => readEnvelope(bad)).toThrow(/kind/);
  });
});

describe('sealed presence', () => {
  function awarenessUpdate(name: string) {
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    awareness.setLocalState({ user: { name, color: '#3b82f6' } });
    const bytes = encodeAwarenessUpdate(awareness, [awareness.clientID]);
    return { awareness, bytes, doc };
  }

  it('hides names and restores them for key holders', async () => {
    const cipher = await DocumentCipher.create('doc', generateSecret());
    const { awareness, bytes } = awarenessUpdate('Ada Lovelace');
    const sealed = await cipher.sealAwareness(0, bytes);
    expect(Buffer.from(sealed).includes('Ada')).toBe(false);
    const opened = await cipher.openAwareness(0, sealed);
    expect(opened.dropped).toBe(0);
    expect(opened.update).toEqual(bytes);
    awareness.destroy();
  });

  it('drops a state replayed under another client id or clock, or with another key', async () => {
    const cipher = await DocumentCipher.create('doc', generateSecret());
    const wrong = await DocumentCipher.create('doc', generateSecret());
    const { awareness, bytes } = awarenessUpdate('Grace');
    const sealed = await cipher.sealAwareness(0, bytes);
    // Rewrite the entry header (client id, clock) and keep the sealed state.
    const [id, clock, json] = decodeEntry(sealed);
    for (const forged of [encodeEntry(id + 1, clock, json), encodeEntry(id, clock + 1, json)]) {
      expect((await cipher.openAwareness(0, forged)).dropped).toBe(1);
    }
    expect((await wrong.openAwareness(0, sealed)).dropped).toBe(1);
    // A plain state in a sealed room is never shown either.
    expect((await cipher.openAwareness(0, bytes)).dropped).toBe(1);
    awareness.destroy();
  });

  it('recognises only well-formed sealed states', async () => {
    const cipher = await DocumentCipher.create('doc', generateSecret());
    const { awareness, bytes } = awarenessUpdate('x');
    const [, , json] = decodeEntry(await cipher.sealAwareness(0, bytes));
    expect(sealedAwarenessEnvelope(json)).toBeDefined();
    expect(sealedAwarenessEnvelope('{"user":{"name":"x"}}')).toBeUndefined();
    expect(sealedAwarenessEnvelope('{"e":"AAAA","name":"x"}')).toBeUndefined();
    expect(sealedAwarenessEnvelope('{"e":"not base64!"}')).toBeUndefined();
    expect(sealedAwarenessEnvelope('null')).toBeUndefined();
    awareness.destroy();
  });
});

function decodeEntry(update: Uint8Array): [number, number, string] {
  const decoder = decoding.createDecoder(update);
  expect(decoding.readVarUint(decoder)).toBe(1);
  return [
    decoding.readVarUint(decoder),
    decoding.readVarUint(decoder),
    decoding.readVarString(decoder),
  ];
}

function encodeEntry(id: number, clock: number, json: string): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint(encoder, id);
  encoding.writeVarUint(encoder, clock);
  encoding.writeVarString(encoder, json);
  return encoding.toUint8Array(encoder);
}
