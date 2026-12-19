/** `[position, deleteCount, insertedText]`, applied in order. */
export type Patch = [number, number, string];

export interface Trace {
  readonly name: string;
  readonly patches: Patch[];
  /** The text after every patch, to check a replay against. */
  readonly endContent: string;
}

/** Seeded synthetic editing trace; the same arguments give the same trace. */
export function syntheticTrace(ops?: number, seed?: number): Trace;
