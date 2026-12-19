// Seeded synthetic editing trace, shared by the Node harness (run.mjs) and the in-browser run
// of the web app's benchmark page.

const WORDS = ['merge', 'line', 'replica', 'state ', 'vector', 'fugue ', 'the ', 'a ', ', '];

/**
 * A cursor that mostly types single letters (sometimes whole words), backspaces, occasionally
 * jumps to a random place, and sometimes deletes a range of up to 20 characters. Patches are
 * `[position, deleteCount, insertedText]`, applied in order.
 */
export function syntheticTrace(ops = 100_000, seed = 0x5eed) {
  let s = seed;
  const random = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x1_0000_0000;
  };
  const patches = [];
  let text = '';
  let cursor = 0;
  for (let i = 0; i < ops; i++) {
    const roll = random();
    if (roll < 0.05) cursor = Math.floor(random() * (text.length + 1));
    if (roll < 0.75 || text.length === 0) {
      const word =
        random() < 0.9
          ? String.fromCharCode(97 + Math.floor(random() * 26))
          : WORDS[Math.floor(random() * WORDS.length)];
      patches.push([cursor, 0, word]);
      text = text.slice(0, cursor) + word + text.slice(cursor);
      cursor += word.length;
    } else if (roll < 0.95 && cursor > 0) {
      patches.push([cursor - 1, 1, '']);
      text = text.slice(0, cursor - 1) + text.slice(cursor);
      cursor -= 1;
    } else {
      const pos = Math.floor(random() * text.length);
      const len = Math.min(1 + Math.floor(random() * 20), text.length - pos);
      if (len === 0) continue;
      patches.push([pos, len, '']);
      text = text.slice(0, pos) + text.slice(pos + len);
      if (cursor > pos) cursor = Math.max(pos, cursor - len);
    }
  }
  return { name: 'synthetic', patches, endContent: text };
}
