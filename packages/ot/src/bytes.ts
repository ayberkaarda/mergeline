/** Minimal binary helpers: unsigned LEB128 varints and length-prefixed UTF-8 strings. */

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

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
    return this.bytes(encoder.encode(s));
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
    return decoder.decode(this.bytes());
  }

  end(): void {
    if (!this.done) throw new CodecError('trailing bytes');
  }
}
