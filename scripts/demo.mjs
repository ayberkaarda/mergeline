#!/usr/bin/env node
// Records the README demo: the lab on the same-sentence scenario (A's cable cut, both clients
// typing into one sentence, the badge diverged with two state hashes), A plugged back in (frames
// on the relay lane, the badge converged, the merged text in author colours), the inspector's
// Items tab with the decisive pair, and the timeline scrubbed through the run. Everything on
// screen is the real app in headless Chromium against a production build and an in-memory relay;
// nothing is drawn over it.
//
// Frames come from the browser's screencast with their paint times, so the animation plays at the
// speed the app ran; only the wait for the timeline page to load is shortened. They are thinned
// to at most FPS per second, identical frames are merged, and the result is encoded as an
// animated WebP with sharp.
//
//   node scripts/demo.mjs                    build, serve on ports 4183 and 8798, record, encode
//   node scripts/demo.mjs --url URL          record from a server that is already running
//   node scripts/demo.mjs --frames DIR       also write the encoded frames to DIR as PNG files,
//                                            with their delays in DIR/delays.json
//
// Output: docs/images/app/demo.webp and docs/images/app/demo-poster.png (the converged lab with
// the inspector's decisive pair), both 1200 px wide.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import sharp from 'sharp';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'docs', 'images', 'app');
/** Ports apart from the dev server, the e2e run and the screenshot script. */
const PORT = 4183;
const RELAY_PORT = 8798;
const RELAY_URL = `http://127.0.0.1:${RELAY_PORT}`;

/**
 * Frames are taken at this size, one CSS pixel to one image pixel, so text stays sharp. At this
 * width the lab toolbar keeps the same two rows while a scenario plays, so nothing jumps.
 */
const VIEWPORT = { width: 1200, height: 840 };
/** Frames per second at most; typing stays smooth and the file stays small. */
const FPS = 15;
/** Shortest frame delay written; some viewers slow down shorter ones. */
const MIN_DELAY_MS = 40;
/** Seconds on the clock the screencast stamps its frames with. */
const now = () => Date.now() / 1000;

function flag(name) {
  const index = process.argv.indexOf(name);
  if (index < 0) return undefined;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    console.error(`${name} needs a value`);
    process.exit(2);
  }
  return value;
}

const externalUrl = flag('--url');
if (externalUrl !== undefined && !/^https?:\/\//.test(externalUrl)) {
  console.error('--url needs an http(s) address');
  process.exit(2);
}
const framesDir = flag('--frames');
const baseURL = externalUrl ?? `http://127.0.0.1:${PORT}`;

function run(command, args, options = {}) {
  return spawn(command, args, { cwd: root, shell: process.platform === 'win32', ...options });
}

function stop(child) {
  if (!child) return;
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/t', '/f']);
  else child.kill();
}

async function waitForServer(url, timeoutMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // Not up yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`Server at ${url} did not start`);
}

async function build() {
  await new Promise((resolve, reject) => {
    const child = run('pnpm', ['--filter', '@mergeline/web', 'build'], { stdio: 'inherit' });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`build: ${code}`))));
  });
}

/** An in-memory relay that accepts the preview origin, and the preview server proxying to it. */
async function startServers() {
  const relay = run('pnpm', ['--filter', '@mergeline/relay', 'exec', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env,
      PORT: String(RELAY_PORT),
      HOST: '127.0.0.1',
      SQLITE_PATH: ':memory:',
      ALLOWED_ORIGINS: baseURL,
    },
  });
  const servers = [relay];
  try {
    await waitForServer(`${RELAY_URL}/healthz`);
    await build();
    servers.push(
      run(
        'pnpm',
        [
          ...['--filter', '@mergeline/web', 'preview'],
          ...['--host', '127.0.0.1', '--port', String(PORT), '--strictPort'],
        ],
        { env: { ...process.env, MERGELINE_RELAY_URL: RELAY_URL } },
      ),
    );
    await waitForServer(baseURL);
  } catch (error) {
    servers.forEach(stop);
    throw error;
  }
  return servers;
}

/** Collects the page's painted frames with their times (seconds) until `stop` is called. */
async function startScreencast(page) {
  const session = await page.context().newCDPSession(page);
  const frames = [];
  session.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    frames.push({ png: Buffer.from(data, 'base64'), at: metadata.timestamp });
    session.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  });
  await session.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
  return {
    frames,
    async stop() {
      await session.send('Page.stopScreencast');
      await session.detach();
      return now();
    },
  };
}

/**
 * Plays the story on the page. `hold` keeps the current state on screen; the app keeps running.
 * Returns the poster image (the converged lab with the decisive pair) and the spans of waiting
 * (a page loading) that the animation shortens.
 */
async function playStory(page) {
  const hold = (ms) => page.waitForTimeout(ms);
  /** Moves the pointer off the controls, so no hover state stays on screen. */
  const rest = () => page.mouse.move(VIEWPORT.width / 2, 118);
  const verdict = (state) => page.locator(`.ml-converge[data-state="${state}"]`);
  const pane = (letter) => page.getByRole('region', { name: `Client ${letter}` });
  const editor = (letter) => page.getByRole('textbox', { name: `Client ${letter} document` });

  await hold(1300);
  // The scenario cuts A's cable, types into the same sentence on both clients, waits and plugs
  // A back in.
  await page.getByRole('button', { name: 'Play scenario' }).click();
  await rest();
  await pane('A').getByRole('switch', { name: 'Client A network cable: cut' }).waitFor();
  await verdict('diverged').waitFor({ timeout: 20_000 });
  await verdict('converged').waitFor({ timeout: 20_000 });
  await page.getByRole('button', { name: 'Play scenario' }).waitFor({ timeout: 20_000 });
  const merged = (await editor('A').textContent()) ?? '';
  if (!merged.includes('signed tested release by Friday')) {
    throw new Error(`demo: unexpected merge: ${merged}`);
  }
  await hold(1600);

  const inspector = page.getByRole('region', { name: 'Inspector' });
  await inspector.getByRole('tab', { name: /^Items/ }).click();
  await rest();
  await inspector.locator('.ml-item[data-decisive]').waitFor();
  await hold(600);
  const poster = await page.screenshot();
  await hold(2000);

  const loading = { from: now() };
  await page.getByRole('button', { name: 'Open in timeline' }).click();
  const slider = page.getByRole('slider', { name: 'Playhead' });
  await slider.waitFor();
  const track = await slider.locator('.sc-lane__track').first().boundingBox();
  if (!track) throw new Error('demo: the timeline has no lanes');
  loading.to = now();
  // The timeline opens at the end of the run; drag the playhead from its start to its end in
  // under three seconds.
  await hold(400);
  const y = track.y + track.height / 2;
  await page.mouse.move(track.x + 1, y);
  await page.mouse.down();
  await hold(500);
  const steps = 45;
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(track.x + 1 + ((track.width - 2) * i) / steps, y);
    await hold(2400 / steps);
  }
  await page.mouse.up();
  await hold(1500);
  return { poster, waits: [loading] };
}

/** Longest a span of waiting lasts in the animation, in seconds. */
const MAX_WAIT = 0.15;

/** Maps a frame time to animation time, with each span of waiting squeezed to MAX_WAIT. */
function squeeze(waits) {
  return (at) => {
    let shift = 0;
    for (const { from, to } of waits) {
      const length = to - from;
      if (length <= MAX_WAIT || at <= from) continue;
      shift += at >= to ? length - MAX_WAIT : (at - from) * (1 - MAX_WAIT / length);
    }
    return at - shift;
  };
}

/**
 * Turns painted frames into WebP frames: at most FPS a second, but the last frame before a pause
 * is always kept, and a frame identical to the one before only lengthens it.
 */
async function toFrames(painted, end, waits) {
  const time = squeeze(waits);
  const minGap = 1 / FPS;
  const thinned = [];
  for (const [index, frame] of painted.entries()) {
    const last = thinned.at(-1);
    const next = painted[index + 1];
    const endsBurst = !next || next.at - frame.at >= minGap;
    if (!last || endsBurst || frame.at - last.at >= minGap) thinned.push(frame);
  }
  const frames = [];
  let previousHash;
  for (const [index, frame] of thinned.entries()) {
    const until = thinned[index + 1]?.at ?? end;
    const delay = Math.max(MIN_DELAY_MS, Math.round((time(until) - time(frame.at)) * 1000));
    const pixels = await sharp(frame.png).raw().toBuffer();
    const hash = createHash('sha1').update(pixels).digest('hex');
    if (hash === previousHash) frames.at(-1).delay += delay;
    else frames.push({ png: frame.png, delay });
    previousHash = hash;
  }
  return frames;
}

/**
 * Lossless: flat interface colours compress better that way than lossy, and lossy frames leave
 * smudges where only part of the screen changes.
 */
async function encode(frames, file) {
  await sharp(
    frames.map((frame) => frame.png),
    { join: { animated: true } },
  )
    .webp({
      lossless: true,
      effort: 6,
      loop: 0,
      delay: frames.map((frame) => frame.delay),
    })
    .toFile(file);
}

async function main() {
  mkdirSync(outDir, { recursive: true });
  const servers = externalUrl ? [] : await startServers();
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      baseURL,
      viewport: VIEWPORT,
      deviceScaleFactor: 1,
      serviceWorkers: 'block',
    });
    await context.addInitScript(() => localStorage.setItem('mergeline:theme', 'dark'));
    const page = await context.newPage();
    await page.goto('/lab');
    await page.locator('.ml-converge[data-state="converged"]').waitFor({ timeout: 20_000 });
    await page.evaluate(() => globalThis.document.fonts.ready);
    await page.mouse.move(0, 0);
    await page.waitForTimeout(500);

    const screencast = await startScreencast(page);
    const { poster, waits } = await playStory(page);
    const end = await screencast.stop();
    await context.close();

    const frames = await toFrames(screencast.frames, end, waits);
    if (framesDir) {
      mkdirSync(framesDir, { recursive: true });
      frames.forEach((frame, index) =>
        writeFileSync(join(framesDir, `${String(index).padStart(4, '0')}.png`), frame.png),
      );
      const delays = frames.map((frame) => frame.delay);
      writeFileSync(join(framesDir, 'delays.json'), `${JSON.stringify(delays)}\n`);
    }
    const demoFile = join(outDir, 'demo.webp');
    await encode(frames, demoFile);
    const posterFile = join(outDir, 'demo-poster.png');
    writeFileSync(posterFile, poster);
    const seconds = frames.reduce((sum, frame) => sum + frame.delay, 0) / 1000;
    console.log(`${demoFile}: ${frames.length} frames, ${seconds.toFixed(1)} s`);
    console.log(posterFile);
  } finally {
    await browser.close();
    servers.forEach(stop);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
