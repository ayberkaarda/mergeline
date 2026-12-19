// Renders the Mergeline mark (two strands merging into one line) to the PNG icons the PWA
// manifest needs. The shape matches apps/web/public/favicon.svg. Run: node scripts/generate-icons.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'apps', 'web', 'public', 'icons');

// --surface-0 and --accent of the dark theme.
const BACKGROUND = [0x0d, 0x0f, 0x11];
const STROKE = [0xc5, 0xee, 0x5c];
const VIEWBOX = 32;
const CORNER_RADIUS = 7;
const SAMPLES = 4; // supersampling per axis

// The mark is drawn on a 20-unit grid and placed in the 32-unit tile, as in favicon.svg.
const MARK_SCALE = 1.2;
const MARK_OFFSET = [3.6, 4];
const MARK_STROKE = 2;
const DOT_RADIUS = 2.25;

function cubic(p0, p1, p2, p3, steps = 24) {
  const points = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    points.push([
      u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
      u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
    ]);
  }
  return points;
}

const toTile = ([x, y]) => [MARK_OFFSET[0] + x * MARK_SCALE, MARK_OFFSET[1] + y * MARK_SCALE];

// favicon.svg: M4 4.5c4 0 5 5.5 8.5 5.5H18 M4 15.5c4 0 5-5.5 8.5-5.5
const polylines = [
  [[4, 4.5], ...cubic([4, 4.5], [8, 4.5], [9, 10], [12.5, 10]), [18, 10]],
  [[4, 15.5], ...cubic([4, 15.5], [8, 15.5], [9, 10], [12.5, 10])],
].map((line) => line.map(toTile));
const dots = [toTile([3.5, 4.5]), toTile([3.5, 15.5])];
const STROKE_WIDTH = MARK_STROKE * MARK_SCALE;

const segments = polylines.flatMap((line) => line.slice(1).map((point, i) => [line[i], point]));

function distanceToSegment(px, py, [[ax, ay], [bx, by]]) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function insideRoundedRect(x, y, size, radius) {
  const cx = Math.min(Math.max(x, radius), size - radius);
  const cy = Math.min(Math.max(y, radius), size - radius);
  return Math.hypot(x - cx, y - cy) <= radius;
}

/**
 * @param {number} size output size in pixels
 * @param {{ maskable?: boolean }} options maskable icons fill the square and keep the glyph in
 *   the inner safe zone
 */
function render(size, { maskable = false } = {}) {
  const glyphScale = maskable ? 0.72 : 1;
  const offset = (VIEWBOX * (1 - glyphScale)) / 2;
  const half = STROKE_WIDTH / 2;
  const pixels = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let bgCover = 0;
      let strokeCover = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const x = ((px + (sx + 0.5) / SAMPLES) / size) * VIEWBOX;
          const y = ((py + (sy + 0.5) / SAMPLES) / size) * VIEWBOX;
          if (!maskable && !insideRoundedRect(x, y, VIEWBOX, CORNER_RADIUS)) continue;
          bgCover++;
          const gx = (x - offset) / glyphScale;
          const gy = (y - offset) / glyphScale;
          if (
            segments.some((segment) => distanceToSegment(gx, gy, segment) <= half) ||
            dots.some(([dx, dy]) => Math.hypot(gx - dx, gy - dy) <= DOT_RADIUS * MARK_SCALE)
          ) {
            strokeCover++;
          }
        }
      }
      const total = SAMPLES * SAMPLES;
      const mix = bgCover ? strokeCover / bgCover : 0;
      const i = (py * size + px) * 4;
      for (let c = 0; c < 3; c++) {
        pixels[i + c] = Math.round(BACKGROUND[c] * (1 - mix) + STROKE[c] * mix);
      }
      pixels[i + 3] = Math.round((bgCover / total) * 255);
    }
  }
  return encodePng(size, size, pixels);
}

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function encodePng(width, height, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  const rows = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    rgba.copy(rows, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

mkdirSync(outDir, { recursive: true });
const outputs = [
  ['icon-192.png', render(192)],
  ['icon-512.png', render(512)],
  ['maskable-512.png', render(512, { maskable: true })],
  ['apple-touch-icon.png', render(180, { maskable: true })],
];
for (const [name, png] of outputs) {
  writeFileSync(join(outDir, name), png);
  console.log(`wrote ${name} (${png.length} bytes)`);
}
