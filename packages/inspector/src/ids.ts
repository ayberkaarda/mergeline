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
  let out = '';
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f) out += char;
    else if (char === '\n') out += '\\n';
    else if (char === '\t') out += '\\t';
    else if (char === '\r') out += '\\r';
    else out += `\\u${code.toString(16).padStart(4, '0')}`;
  }
  return out;
}

/** Whether the UTF-16 unit at `index` opens a surrogate pair (the first half of an emoji, …). */
const opensPair = (text: string, index: number) => {
  const code = text.charCodeAt(index);
  return code >= 0xd800 && code <= 0xdbff;
};

/** The first `max` UTF-16 units of `text`, or one fewer if `max` would split a code point. */
export function head(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = max > 0 && opensPair(text, max - 1) ? max - 1 : max;
  return text.slice(0, Math.max(0, end));
}

/** Shortens long content for a table cell or chip, keeping the start and whole code points. */
export function clip(text: string, max: number): string {
  return text.length > max ? `${head(text, max - 1)}…` : text;
}
