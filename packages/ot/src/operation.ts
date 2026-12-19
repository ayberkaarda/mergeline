/**
 * Plain-text operations for operational transformation (OT).
 *
 * An operation walks over the whole document once from left to right. Each component either
 * keeps (`retain`), adds (`insert`) or removes (`delete`) characters at the cursor. Lengths count
 * UTF-16 code units, the same unit as JavaScript strings and `Y.Text`.
 *
 * Operations are kept in a canonical form: no empty components, adjacent components of the same
 * kind are merged, and an insert directly next to a delete always comes first. Two operations
 * with the same effect therefore have the same components (trailing retains included).
 */

export type Component = { retain: number } | { insert: string } | { delete: number };

export interface Operation {
  readonly components: readonly Component[];
  /** Length of the document the operation applies to. */
  readonly baseLength: number;
  /** Length of the document after applying it. */
  readonly targetLength: number;
}

export class OperationError extends Error {
  override readonly name = 'OperationError';
}

export const isRetain = (c: Component): c is { retain: number } => 'retain' in c;
export const isInsert = (c: Component): c is { insert: string } => 'insert' in c;
export const isDelete = (c: Component): c is { delete: number } => 'delete' in c;

/** Builds an operation component by component, keeping it canonical. */
export class OperationBuilder {
  readonly #components: Component[] = [];
  #baseLength = 0;
  #targetLength = 0;

  retain(n: number): this {
    checkCount(n);
    if (n === 0) return this;
    this.#baseLength += n;
    this.#targetLength += n;
    const last = this.#components.at(-1);
    if (last && isRetain(last)) last.retain += n;
    else this.#components.push({ retain: n });
    return this;
  }

  insert(text: string): this {
    if (text.length === 0) return this;
    this.#targetLength += text.length;
    const components = this.#components;
    const last = components.at(-1);
    if (last && isInsert(last)) {
      last.insert += text;
    } else if (last && isDelete(last)) {
      // Canonical order: insert before delete.
      const before = components.at(-2);
      if (before && isInsert(before)) before.insert += text;
      else components.splice(components.length - 1, 0, { insert: text });
    } else {
      components.push({ insert: text });
    }
    return this;
  }

  delete(n: number): this {
    checkCount(n);
    if (n === 0) return this;
    this.#baseLength += n;
    const last = this.#components.at(-1);
    if (last && isDelete(last)) last.delete += n;
    else this.#components.push({ delete: n });
    return this;
  }

  build(): Operation {
    return {
      components: this.#components.map((c) => ({ ...c })),
      baseLength: this.#baseLength,
      targetLength: this.#targetLength,
    };
  }
}

function checkCount(n: number): void {
  if (!Number.isInteger(n) || n < 0) throw new OperationError(`invalid length ${n}`);
}

/** A deeply frozen copy of `op`, safe to keep while the caller goes on using the original. */
export function freeze(op: Operation): Operation {
  if (
    Object.isFrozen(op) &&
    Object.isFrozen(op.components) &&
    op.components.every(Object.isFrozen)
  ) {
    return op;
  }
  return Object.freeze({
    components: Object.freeze(op.components.map((c) => Object.freeze({ ...c }))),
    baseLength: op.baseLength,
    targetLength: op.targetLength,
  });
}

/** Builds an operation from components, normalising them. */
export function operation(components: readonly Component[]): Operation {
  const b = new OperationBuilder();
  for (const c of components) push(b, c);
  return b.build();
}

function push(b: OperationBuilder, c: Component): void {
  if (isRetain(c)) b.retain(c.retain);
  else if (isInsert(c)) b.insert(c.insert);
  else b.delete(c.delete);
}

/** The operation that leaves a document of `length` unchanged. */
export function identity(length: number): Operation {
  return new OperationBuilder().retain(length).build();
}

/** Inserts `text` at `index` into a document of `length`. */
export function insertAt(length: number, index: number, text: string): Operation {
  checkRange(length, index, 0);
  return new OperationBuilder()
    .retain(index)
    .insert(text)
    .retain(length - index)
    .build();
}

/** Deletes `count` characters at `index` from a document of `length`. */
export function deleteAt(length: number, index: number, count: number): Operation {
  checkRange(length, index, count);
  return new OperationBuilder()
    .retain(index)
    .delete(count)
    .retain(length - index - count)
    .build();
}

function checkRange(length: number, index: number, count: number): void {
  checkCount(index);
  checkCount(count);
  if (index + count > length) {
    throw new OperationError(`range ${index}+${count} outside a document of length ${length}`);
  }
}

export function isNoop(op: Operation): boolean {
  return op.components.every(isRetain);
}

/** Applies `op` to `doc`. Throws if the lengths do not match. */
export function apply(doc: string, op: Operation): string {
  if (doc.length !== op.baseLength) {
    throw new OperationError(
      `operation expects length ${op.baseLength}, document has ${doc.length}`,
    );
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const c of op.components) {
    if (isRetain(c)) {
      parts.push(doc.slice(cursor, cursor + c.retain));
      cursor += c.retain;
    } else if (isInsert(c)) {
      parts.push(c.insert);
    } else {
      cursor += c.delete;
    }
  }
  return parts.join('');
}

/** The operation that undoes `op` when applied to `apply(doc, op)`. */
export function invert(doc: string, op: Operation): Operation {
  if (doc.length !== op.baseLength) {
    throw new OperationError(
      `operation expects length ${op.baseLength}, document has ${doc.length}`,
    );
  }
  const b = new OperationBuilder();
  let cursor = 0;
  for (const c of op.components) {
    if (isRetain(c)) {
      b.retain(c.retain);
      cursor += c.retain;
    } else if (isInsert(c)) {
      b.delete(c.insert.length);
    } else {
      b.insert(doc.slice(cursor, cursor + c.delete));
      cursor += c.delete;
    }
  }
  return b.build();
}

/**
 * Reads the components of an operation in arbitrarily sized pieces, which is what `compose` and
 * `transform` need when two operations cut the document at different places.
 */
class Cursor {
  #index = 0;
  /** Characters of the current component already consumed. */
  #offset = 0;

  constructor(readonly components: readonly Component[]) {}

  peek(): Component | undefined {
    const c = this.components[this.#index];
    if (!c || this.#offset === 0) return c;
    if (isRetain(c)) return { retain: c.retain - this.#offset };
    if (isInsert(c)) return { insert: c.insert.slice(this.#offset) };
    return { delete: c.delete - this.#offset };
  }

  /** Consumes at most `max` characters of the current component and returns them. */
  take(max = Infinity): Component | undefined {
    const c = this.peek();
    if (!c) return undefined;
    const size = componentSize(c);
    if (size <= max) {
      this.#index++;
      this.#offset = 0;
      return c;
    }
    this.#offset += max;
    if (isRetain(c)) return { retain: max };
    if (isInsert(c)) return { insert: c.insert.slice(0, max) };
    return { delete: max };
  }
}

function componentSize(c: Component): number {
  if (isRetain(c)) return c.retain;
  if (isInsert(c)) return c.insert.length;
  return c.delete;
}

/**
 * Composes two consecutive operations into one: `apply(apply(s, a), b) === apply(s, compose(a,
 * b))`. Requires `a.targetLength === b.baseLength`.
 */
export function compose(a: Operation, b: Operation): Operation {
  if (a.targetLength !== b.baseLength) {
    throw new OperationError(
      `cannot compose: first produces length ${a.targetLength}, second expects ${b.baseLength}`,
    );
  }
  const out = new OperationBuilder();
  const ca = new Cursor(a.components);
  const cb = new Cursor(b.components);
  for (;;) {
    const pa = ca.peek();
    const pb = cb.peek();
    if (!pa && !pb) break;
    // Deletes in `a` touch characters `b` never sees.
    if (pa && isDelete(pa)) {
      out.delete(pa.delete);
      ca.take();
      continue;
    }
    // Inserts in `b` do not consume anything from `a`.
    if (pb && isInsert(pb)) {
      out.insert(pb.insert);
      cb.take();
      continue;
    }
    if (!pa || !pb) throw new OperationError('cannot compose: operations have different lengths');
    const n = Math.min(componentSize(pa), componentSize(pb));
    const xa = ca.take(n)!;
    const xb = cb.take(n)!;
    if (isRetain(xa)) {
      // a kept the characters; b decides.
      push(out, xb);
    } else if (isInsert(xa)) {
      // a inserted them; b keeps them (insert) or deletes them (nothing).
      if (isRetain(xb)) out.insert(xa.insert);
    }
  }
  return out.build();
}

/**
 * Transforms two concurrent operations on the same document. Returns `[a', b']` such that
 * `apply(apply(s, a), b') === apply(apply(s, b), a')` (property TP1).
 *
 * When both insert at the same position, `aFirst` decides whose text ends up on the left. Every
 * replica must make the same choice for the same pair of operations; the server and clients use
 * the site ids of the operations' authors.
 */
export function transform(a: Operation, b: Operation, aFirst: boolean): [Operation, Operation] {
  if (a.baseLength !== b.baseLength) {
    throw new OperationError(
      `cannot transform: base lengths ${a.baseLength} and ${b.baseLength} differ`,
    );
  }
  const a2 = new OperationBuilder();
  const b2 = new OperationBuilder();
  const ca = new Cursor(a.components);
  const cb = new Cursor(b.components);
  for (;;) {
    const pa = ca.peek();
    const pb = cb.peek();
    if (!pa && !pb) break;
    const aInserts = pa !== undefined && isInsert(pa);
    const bInserts = pb !== undefined && isInsert(pb);
    if (aInserts && (aFirst || !bInserts)) {
      a2.insert(pa.insert);
      b2.retain(pa.insert.length);
      ca.take();
      continue;
    }
    if (bInserts) {
      b2.insert(pb.insert);
      a2.retain(pb.insert.length);
      cb.take();
      continue;
    }
    if (!pa || !pb) throw new OperationError('cannot transform: operations have different lengths');
    const n = Math.min(componentSize(pa), componentSize(pb));
    const xa = ca.take(n)!;
    const xb = cb.take(n)!;
    if (isRetain(xa) && isRetain(xb)) {
      a2.retain(n);
      b2.retain(n);
    } else if (isDelete(xa) && isRetain(xb)) {
      a2.delete(n);
    } else if (isRetain(xa) && isDelete(xb)) {
      b2.delete(n);
    }
    // Both deleted the same characters: neither side needs to delete them again.
  }
  return [a2.build(), b2.build()];
}
