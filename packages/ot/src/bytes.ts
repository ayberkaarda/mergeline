/**
 * Minimal binary helpers: unsigned LEB128 varints, length-prefixed bytes and strings.
 *
 * Strings are written as their UTF-16 code units, each as a varint (one byte for ASCII). Unlike
 * UTF-8 this is lossless for every JavaScript string: a byte-order mark survives, and so does a
 * lone surrogate left by an edit that split a character pair. OT positions count code units, so
 * the wire format must never change how many there are.
 */

export class CodecError extends Error {
  override readonly name = 'CodecError';
}

export class Writer {
  readonly #bytes: number[] = [];

  uint(n: number): this {
    if (!Number.isSafeInteger(n) || n < 0) throw new CodecError(`invalid uint ${n}`);
    while (n >= 0x80) {
      this.#bytes.push((n % 0x80) | 0x80);
      n = Math.floor(n / 0x80);
    }
    this.#bytes.push(n);
    return this;
  }

  string(s: string): this {
    this.uint(s.length);
    for (let i = 0; i < s.length; i++) this.uint(s.charCodeAt(i));
    return this;
  }

  /** Length-prefixed raw bytes. */
  bytes(data: Uint8Array): this {
    this.uint(data.length);
    for (const b of data) this.#bytes.push(b);
    return this;
  }

  finish(): Uint8Array {
    return Uint8Array.from(this.#bytes);
  }
}

export class Reader {
  #pos = 0;

  constructor(readonly data: Uint8Array) {}

  get done(): boolean {
    return this.#pos === this.data.length;
  }

  uint(): number {
    let n = 0;
    let scale = 1;
    for (;;) {
      const b = this.data[this.#pos++];
      if (b === undefined) throw new CodecError('truncated varint');
      n += (b & 0x7f) * scale;
      if (!Number.isSafeInteger(n)) throw new CodecError('varint too large');
      if (b < 0x80) return n;
      scale *= 0x80;
    }
  }

  bytes(): Uint8Array {
    const length = this.uint();
    if (this.#pos + length > this.data.length) throw new CodecError('truncated field');
    const out = this.data.slice(this.#pos, this.#pos + length);
    this.#pos += length;
    return out;
  }

  string(): string {
    const length = this.uint();
    if (this.#pos + length > this.data.length) throw new CodecError('truncated string');
    const units = new Uint16Array(length);
    for (let i = 0; i < length; i++) {
      const unit = this.uint();
      if (unit > 0xffff) throw new CodecError('invalid UTF-16 code unit');
      units[i] = unit;
    }
    // Chunked to stay below argument-count limits for long strings.
    let out = '';
    for (let i = 0; i < length; i += 4096) {
      out += String.fromCharCode(...units.subarray(i, i + 4096));
    }
    return out;
  }

  end(): void {
    if (!this.done) throw new CodecError('trailing bytes');
  }
}
