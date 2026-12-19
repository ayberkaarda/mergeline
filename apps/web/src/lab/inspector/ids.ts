/** A Yjs struct id: the author's client id and the author's clock at the first unit. */
export interface StructId {
  readonly client: number;
  readonly clock: number;
}

/** Turns a Yjs client id into the short label used everywhere in the lab (`A`, `B`, or the id). */
export type ClientLabel = (client: number) => string;

export const sameId = (a: StructId | null, b: StructId | null): boolean =>
  a === b || (a !== null && b !== null && a.client === b.client && a.clock === b.clock);

/** `A:27`, or `–` for no id (an insert at the very start or end of a type). */
export function idText(id: StructId | null, label: ClientLabel): string {
  return id ? `${label(id.client)}:${id.clock}` : '–';
}

/** `A:27–33` for a run of `length` units starting at `clock`, `A:27` for a single unit. */
export function rangeText(client: number, clock: number, length: number, label: ClientLabel) {
  const last = clock + Math.max(length, 1) - 1;
  return last === clock ? `${label(client)}:${clock}` : `${label(client)}:${clock}–${last}`;
}

/** Control characters shown as escapes, so every unit of content stays visible. */
export function printable(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]/g, (char) => {
    switch (char) {
      case '\n':
        return '\\n';
      case '\t':
        return '\\t';
      case '\r':
        return '\\r';
      default:
        return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
    }
  });
}

/** Shortens long content for a table cell or chip, keeping the start. */
export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
