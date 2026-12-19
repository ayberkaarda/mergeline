/**
 * State vectors of the Mergeline CRDT: `0x02 count (replica count)*`, every integer an unsigned
 * LEB128 varint (see `crates/mergeline-crdt/src/encoding.rs`). The count of a replica is how many
 * of its items a document holds.
 */
export type CrdtVector = ReadonlyMap<number, number>;

const TAG_STATE_VECTOR = 0x02;

/** Decodes an encoded state vector; throws on malformed input. */
export function decodeVector(bytes: Uint8Array): CrdtVector {
  let at = 0;
  const varint = (): number => {
    let value = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = bytes[at++];
      if (byte === undefined) throw new Error('State vector ends early');
      value += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) {
        if (value > 0xffff_ffff) throw new Error('State vector value too large');
        return value;
      }
    }
    throw new Error('State vector varint too long');
  };
  if (bytes[at++] !== TAG_STATE_VECTOR) throw new Error('Not a state vector');
  const vector = new Map<number, number>();
  for (let left = varint(); left > 0; left--) {
    const replica = varint();
    vector.set(replica, varint());
  }
  if (at !== bytes.length) throw new Error('Bytes after the state vector');
  return vector;
}

/** Whether `vector` holds an item `other` does not have. */
export function hasMoreThan(vector: CrdtVector, other: CrdtVector): boolean {
  for (const [replica, count] of vector) {
    if (count > (other.get(replica) ?? 0)) return true;
  }
  return false;
}
