#!/usr/bin/env node
// Captures README screenshots of the web app (documents list and editor, desktop and phone, dark
// and light; the lab with two clients diverged and converged and with four clients, and the
// inspector dock; the timeline replaying a lab run, desktop and phone; the OT vs CRDT comparison
// stepped into a server outage, desktop and phone; the lab on the Mergeline CRDT after the
// same-sentence scenario and the benchmark page after a run in the browser, desktop and phone;
// the share dialog of an end-to-end encrypted document and the locked state of a link without
// its key, desktop and phone, dark and light)
// into docs/images/app. Runs
// headless Chromium against a production build and an in-memory relay, so the editor shots show
// two collaborators' carets and faces.
//
//   node scripts/screenshots.mjs              build, serve on a free port, capture
//   node scripts/screenshots.mjs --url URL    capture from a server that is already running
//                                             (and proxies to a relay that accepts its origin)
//   node scripts/screenshots.mjs --only NAME  capture one group: documents, lab, timeline,
//                                             compare, engine, benchmark or share
//
// SCREENSHOT_PORT and SCREENSHOT_RELAY_PORT move the preview server and relay off their defaults.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'docs', 'images', 'app');
const PORT = Number(process.env.SCREENSHOT_PORT ?? 4179);
/** An own relay for the shots; the preview server proxies relay paths to it. */
const RELAY_PORT = Number(process.env.SCREENSHOT_RELAY_PORT ?? 8797);
const RELAY_URL = `http://127.0.0.1:${RELAY_PORT}`;

const urlFlag = process.argv.indexOf('--url');
const externalUrl = urlFlag > -1 ? process.argv[urlFlag + 1] : undefined;
if (urlFlag > -1 && !/^https?:\/\//.test(externalUrl ?? '')) {
  console.error('--url needs an http(s) address');
  process.exit(2);
}
const baseURL = externalUrl ?? `http://127.0.0.1:${PORT}`;
const GROUPS = ['documents', 'lab', 'timeline', 'compare', 'engine', 'benchmark', 'share'];
const onlyFlag = process.argv.indexOf('--only');
const only = onlyFlag > -1 ? process.argv[onlyFlag + 1] : undefined;
if (onlyFlag > -1 && !GROUPS.includes(only)) {
  console.error(`--only needs one of: ${GROUPS.join(', ')}`);
  process.exit(2);
}
const wanted = (group) => only === undefined || only === group;

const THEMES = ['dark', 'light'];
const DEVICES = [
  { name: '', viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
  { name: '-mobile', viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true },
];

/** Identities stored before the app loads: the author of the shots and two collaborators. */
const AUTHOR = { name: 'Ada', slot: 'c' };
const COLLABORATORS = [
  { name: 'Tomas', slot: 'a' },
  { name: 'Mira', slot: 'b' },
];

/** Sample documents, oldest first; the last one is opened in the editor shots. */
const SAMPLE_TITLES = [
  'Reading list',
  'Garden layout',
  'Reading group, week 6',
  'Release checklist',
  'Kitchen renovation plan',
];

function run(command, args, options = {}) {
  return spawn(command, args, { cwd: root, shell: process.platform === 'win32', ...options });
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

async function createDocument(page, title) {
  await page.goto('/');
  await page.getByRole('button', { name: 'New document' }).click();
  await page.waitForURL(/\/d\//);
  const field = page.getByRole('textbox', { name: 'Document title' });
  await field.fill(title);
  await field.press('Enter');
  // The breadcrumb shows the stored title: leaving earlier could cut the write short.
  await page.locator('.editor-page__crumb [aria-current="page"]', { hasText: title }).waitFor();
  await page.locator('.save-indicator', { hasText: /^Saved$/ }).waitFor();
}

/**
 * The share link of the open document, read from its Share dialog: a path with the key after
 * `#k=`, which is what a collaborator needs to open an encrypted document.
 */
async function shareLinkPath(page) {
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  const link = await page.locator('.share-dialog__url').textContent();
  await page.getByRole('button', { name: 'Done' }).click();
  const url = new URL(link ?? '');
  return `${url.pathname}${url.hash}`;
}

/**
 * A fixed, made-up key and fingerprint in place of the real ones before a capture: a picture of
 * the Share dialog must never publish a working key, least of all one of an external deployment.
 */
const DISPLAY_KEY = '#k=EXAMPLE-not-a-real-key-00000000000000000000';
const DISPLAY_FINGERPRINT = 'AES-GCM 256 · fingerprint 3A9F 61C2 0B7E';

async function showSyntheticKey(page) {
  await page.evaluate(
    ({ key, fingerprint }) => {
      for (const element of document.querySelectorAll('.sc-link__key')) element.textContent = key;
      for (const element of document.querySelectorAll('.share-dialog__url')) {
        element.setAttribute('title', `${element.textContent ?? ''}`);
      }
      for (const element of document.querySelectorAll('.share-dialog__fingerprint')) {
        element.textContent = fingerprint;
      }
    },
    { key: DISPLAY_KEY, fingerprint: DISPLAY_FINGERPRINT },
  );
  const shown = await page.locator('.share-dialog').innerHTML();
  if (/#k=(?!EXAMPLE)/.test(shown)) throw new Error('a real key is still visible in the dialog');
}

async function writeKitchenPlan(page) {
  const content = page.getByRole('textbox', { name: 'Document content' });
  await content.click();
  const type = (text) => page.keyboard.type(text);
  const enter = () => page.keyboard.press('Enter');
  await type(
    'Fitters arrive on Monday the 14th. Everything below has to be decided before then; ' +
      'anything still open on Friday gets the default.',
  );
  await enter();
  await page.getByRole('button', { name: 'Heading 2' }).click();
  await type('Decisions');
  await enter();
  await page.getByRole('button', { name: 'Bulleted list' }).click();
  await type('Worktop: oak, oiled. Order it before the fitters arrive on the 14th.');
  await enter();
  await type('Tiles: matte, large format, grout in warm grey.');
  await enter();
  await type('Sink: single bowl, undermount.');
  await enter();
  await enter();
  await page.getByRole('button', { name: 'Heading 2' }).click();
  await type('Budget');
  await enter();
  await type(
    'Labour is fixed at the quote. Materials carry a ten percent margin; the worktop is the ' +
      'largest line, so it gets ordered first.',
  );
  await enter();
  await page.getByRole('button', { name: 'Heading 2' }).click();
  await type('Open questions');
  await enter();
  await page.getByRole('button', { name: 'Bulleted list' }).click();
  await type('Do the cabinet doors come pre-drilled for the handles?');
  await page.locator('.save-indicator', { hasText: /^Saved$/ }).waitFor();
}

async function settle(page) {
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(250);
}

async function withIdentity(context, identity) {
  await context.addInitScript((value) => {
    localStorage.setItem('mergeline:identity', JSON.stringify(value));
  }, identity);
}

/** Selects the first occurrence of `text` in a page's editor, as a mouse drag would. */
async function selectText(page, text) {
  await page.getByRole('textbox', { name: 'Document content' }).click();
  await page.evaluate((needle) => {
    const root = document.querySelector('.ml-editor__content');
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = node.data.indexOf(needle);
      if (index < 0) continue;
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + needle.length);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      return;
    }
  }, text);
}

/**
 * Two collaborators open the document: Tomas with his caret at the end, Mira selecting a phrase.
 * Their pages stay open (and focused in their own contexts) while the author's shots are taken.
 */
async function joinCollaborators(browser, editorPath) {
  const contexts = [];
  for (const identity of COLLABORATORS) {
    const context = await browser.newContext({ baseURL, serviceWorkers: 'block' });
    await withIdentity(context, identity);
    const page = await context.newPage();
    await page.goto(editorPath);
    await page.getByRole('button', { name: 'Open document' }).click();
    await page.locator('.sync-status__state', { hasText: /^Synced$/ }).waitFor();
    await page.getByText('Do the cabinet doors').waitFor();
    if (identity.name === 'Mira') {
      await selectText(page, 'before the fitters arrive');
    } else {
      await page.getByRole('textbox', { name: 'Document content' }).click();
      await page.keyboard.press('Control+End');
    }
    contexts.push(context);
  }
  return contexts;
}

async function capture(browser, device) {
  const context = await browser.newContext({
    baseURL,
    viewport: device.viewport,
    deviceScaleFactor: device.deviceScaleFactor,
    isMobile: device.isMobile ?? false,
    hasTouch: device.isMobile ?? false,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  await withIdentity(context, AUTHOR);
  const page = await context.newPage();
  for (const title of SAMPLE_TITLES) await createDocument(page, title);
  await writeKitchenPlan(page);
  await page.locator('.sync-status__state', { hasText: /^Synced$/ }).waitFor();
  const editorPath = new URL(page.url()).pathname;
  const collaborators = await joinCollaborators(browser, await shareLinkPath(page));

  const files = [];
  for (const theme of THEMES) {
    await page.evaluate((value) => localStorage.setItem('mergeline:theme', value), theme);

    await page.goto('/');
    await settle(page);
    const listFile = join(outDir, `documents${device.name}-${theme}.png`);
    await page.screenshot({ path: listFile });
    files.push(listFile);

    await page.goto(editorPath);
    await page.getByRole('textbox', { name: 'Document content' }).waitFor();
    await page.evaluate(
      () => document.activeElement instanceof HTMLElement && document.activeElement.blur(),
    );
    // Both carets with their name flags (shown for a few seconds after a caret appears).
    await page
      .locator('.ml-caret:not(.ml-caret--idle)')
      .nth(COLLABORATORS.length - 1)
      .waitFor();
    await settle(page);
    const editorFile = join(outDir, `editor${device.name}-${theme}.png`);
    await page.screenshot({ path: editorFile, fullPage: device.isMobile ?? false });
    files.push(editorFile);
  }
  for (const other of collaborators) await other.close();
  await context.close();
  return files;
}

/** Lab scenarios played to a telling moment: diverged, converged, four clients mid-merge. */
async function captureLab(browser) {
  const files = [];
  for (const theme of THEMES) {
    const context = await browser.newContext({
      baseURL,
      viewport: { width: 1440, height: 900 },
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
    });
    const page = await context.newPage();
    await page.goto('/');
    await page.evaluate((value) => localStorage.setItem('mergeline:theme', value), theme);
    const verdict = (state) => page.locator(`.ml-converge[data-state="${state}"]`);
    const inspector = page.getByRole('region', { name: 'Inspector' });
    const shoot = async (name, target = page) => {
      await settle(page);
      const file = join(outDir, `${name}-${theme}.png`);
      await target.screenshot({ path: file });
      files.push(file);
    };

    await page.goto('/lab');
    await verdict('converged').waitFor();
    await page.getByRole('button', { name: 'Play scenario' }).click();
    // Lost frames on B's link can flip the badge to "syncing" for a moment; shoot when it is not.
    for (let attempt = 0; attempt < 10; attempt++) {
      await verdict('diverged').waitFor({ timeout: 20_000 });
      await page.waitForTimeout(300);
      if (await verdict('diverged').isVisible()) break;
    }
    await shoot('lab-diverged');
    // While A is cut off: B and the relay have B's edits, A does not.
    await inspector.getByRole('tab', { name: /^Clocks/ }).click();
    await shoot('inspector-clocks', inspector);
    await verdict('converged').waitFor({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Play scenario' }).waitFor({ timeout: 20_000 });
    await inspector.getByRole('tab', { name: /^Items/ }).click();
    await inspector.locator('.ml-item[data-decisive]').waitFor();
    await page.waitForTimeout(600);
    await shoot('lab-converged');
    await shoot('inspector-items', inspector);
    await inspector.getByRole('tab', { name: /^Op log/ }).click();
    await shoot('inspector-log', inspector);

    await page.getByRole('combobox').selectOption('standup');
    await page.getByRole('region', { name: 'Client D' }).getByText('Offline').waitFor();
    await page.getByText('Fuzz: 10 000 seeds, all converged').first().waitFor({ timeout: 20_000 });
    await page.waitForTimeout(400);
    await shoot('lab-four');
    await context.close();
  }
  return files;
}

/**
 * The timeline replaying a real lab run: the same-sentence scenario, then a few edits typed by
 * hand on both clients, with B's cable cut for some of them, so the lanes show runs of typing,
 * an offline span and the sync that delivered it.
 */
async function captureTimeline(browser) {
  const files = [];
  for (const device of DEVICES) {
    for (const theme of THEMES) {
      const context = await browser.newContext({
        baseURL,
        viewport: device.viewport,
        deviceScaleFactor: device.deviceScaleFactor,
        isMobile: device.isMobile ?? false,
        hasTouch: device.isMobile ?? false,
        reducedMotion: 'reduce',
        serviceWorkers: 'block',
      });
      const page = await context.newPage();
      await page.goto('/');
      await page.evaluate((value) => localStorage.setItem('mergeline:theme', value), theme);
      await page.goto('/lab');
      const converged = () =>
        page.locator('.ml-converge[data-state="converged"]').waitFor({ timeout: 30_000 });
      await converged();
      await page.getByRole('button', { name: 'Play scenario' }).click();
      await page.getByRole('button', { name: 'Playing scenario' }).waitFor();
      await page.getByRole('button', { name: 'Play scenario' }).waitFor({ timeout: 30_000 });
      await converged();

      const pane = (letter) => page.getByRole('region', { name: `Client ${letter}` });
      const type = async (letter, where, text) => {
        await pane(letter)
          .getByRole('textbox', { name: `Client ${letter} document` })
          .click();
        await page.keyboard.press(where === 'end' ? 'Control+End' : 'Control+Home');
        await page.keyboard.type(text, { delay: 45 });
        await page.waitForTimeout(900);
      };
      const cable = (letter) => pane(letter).getByRole('switch').click();
      await type('A', 'end', ' Tag the build first.');
      await cable('B');
      await type('B', 'end', ' Notes go out on Monday.');
      await type('A', 'start', 'Draft: ');
      await type('B', 'end', ' Ask design for the banner.');
      await cable('B');
      await converged();
      await type('A', 'end', ' Done.');
      await converged();
      await page.getByRole('button', { name: 'Open in timeline' }).click();
      const slider = page.getByRole('slider', { name: 'Playhead' });
      await slider.waitFor();
      // Part-way: B's offline edits are in, later typing is still to come.
      const ops = Number(
        / of (\d+)/.exec((await slider.getAttribute('aria-valuetext')) ?? '')?.[1],
      );
      await slider.focus();
      await page.keyboard.press('Home');
      for (let step = 0; step < Math.ceil(ops * 0.6); step++)
        await page.keyboard.press('ArrowRight');
      await slider.blur();
      await settle(page);
      const file = join(outDir, `timeline${device.name}-${theme}.png`);
      await page.screenshot({ path: file, fullPage: device.isMobile ?? false });
      files.push(file);
      await context.close();
    }
  }
  return files;
}

/**
 * The OT vs CRDT page on the server-outage scenario, stepped to the checkpoint taken while the
 * server is down: the OT clients still differ, the CRDT peers with a direct link already agree.
 * The desktop shot is taller than the others so both result boxes fit.
 */
/** A context per device and theme, with the theme stored before the page loads. */
async function themedPage(browser, device, theme, viewport = device.viewport) {
  const context = await browser.newContext({
    baseURL,
    viewport,
    deviceScaleFactor: device.deviceScaleFactor,
    isMobile: device.isMobile ?? false,
    hasTouch: device.isMobile ?? false,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  await context.addInitScript((value) => localStorage.setItem('mergeline:theme', value), theme);
  return { context, page: await context.newPage() };
}

/** The lab on the Mergeline CRDT after the same-sentence scenario, merged and converged. */
async function captureEngine(browser) {
  const files = [];
  for (const device of DEVICES) {
    for (const theme of THEMES) {
      const { context, page } = await themedPage(browser, device, theme);
      await page.goto('/lab?engine=mergeline');
      const verdict = (state) => page.locator(`.ml-converge[data-state="${state}"]`);
      await verdict('converged').waitFor({ timeout: 20_000 });
      await page.getByRole('button', { name: 'Play scenario' }).click();
      await verdict('diverged').waitFor({ timeout: 20_000 });
      await page.getByRole('button', { name: 'Play scenario' }).waitFor({ timeout: 30_000 });
      await verdict('converged').waitFor({ timeout: 20_000 });
      const merged = await page.getByRole('textbox', { name: 'Client A document' }).inputValue();
      if (!merged.includes('Ship the signed tested release by Friday.')) {
        throw new Error(`engine: unexpected merge: ${merged}`);
      }
      await settle(page);
      const file = join(outDir, `lab-mergeline${device.name}-${theme}.png`);
      await page.screenshot({ path: file, fullPage: device.isMobile ?? false });
      files.push(file);
      await context.close();
    }
  }
  return files;
}

/** The benchmark page: the published run, and on desktop also a finished run in the browser. */
async function captureBenchmark(browser) {
  const files = [];
  for (const device of DEVICES) {
    for (const theme of THEMES) {
      const viewport = device.isMobile ? device.viewport : { width: 1440, height: 1000 };
      const { context, page } = await themedPage(browser, device, theme, viewport);
      await page.goto('/benchmark');
      await page.getByRole('heading', { name: 'Benchmark', level: 1 }).waitFor();
      await settle(page);
      const file = join(outDir, `benchmark${device.name}-${theme}.png`);
      await page.screenshot({ path: file, fullPage: device.isMobile ?? false });
      files.push(file);
      if (!device.isMobile) {
        await page.getByRole('button', { name: 'Run in this browser' }).click();
        const live = page.locator('[data-live-state="done"]');
        await live.waitFor({ timeout: 120_000 });
        await live.scrollIntoViewIfNeeded();
        await settle(page);
        const liveFile = join(outDir, `benchmark-live-${theme}.png`);
        await live.screenshot({ path: liveFile });
        files.push(liveFile);
      }
      await context.close();
    }
  }
  return files;
}

async function captureCompare(browser) {
  const files = [];
  for (const device of DEVICES) {
    for (const theme of THEMES) {
      const viewport = device.isMobile ? device.viewport : { width: 1440, height: 1240 };
      const context = await browser.newContext({
        baseURL,
        viewport,
        deviceScaleFactor: device.deviceScaleFactor,
        isMobile: device.isMobile ?? false,
        hasTouch: device.isMobile ?? false,
        reducedMotion: 'reduce',
        serviceWorkers: 'block',
      });
      const page = await context.newPage();
      await page.goto('/');
      await page.evaluate((value) => localStorage.setItem('mergeline:theme', value), theme);
      await page.goto('/compare?scenario=server-outage');
      const slider = page.getByRole('slider', { name: 'Virtual time' });
      await slider.waitFor();
      await slider.focus();
      await page.keyboard.press('End');
      for (let step = 0; step < 200; step++) {
        if ((await slider.getAttribute('aria-valuetext'))?.startsWith('2,500 ms')) break;
        await page.keyboard.press('ArrowLeft');
      }
      // A changed scenario must not quietly produce a shot of some other moment.
      const at = await slider.getAttribute('aria-valuetext');
      if (!at?.startsWith('2,500 ms ')) throw new Error(`compare: no 2,500 ms moment (at ${at})`);
      for (const engine of ['ot', 'crdt']) {
        const result = page.getByTestId(`${engine}-result`);
        if (!(await result.textContent())?.includes('At 2,500 ms')) {
          throw new Error(`compare: the ${engine} result does not show 2,500 ms`);
        }
      }
      const checkpoints = page
        .getByRole('listitem')
        .filter({ hasText: 'Checkpoint: Server still down.' });
      if ((await checkpoints.count()) !== 2) {
        throw new Error('compare: the server-down checkpoint is not shown in both columns');
      }
      await slider.blur();
      await settle(page);
      const file = join(outDir, `compare${device.name}-${theme}.png`);
      await page.screenshot({ path: file, fullPage: device.isMobile ?? false });
      files.push(file);
      await context.close();
    }
  }
  return files;
}

/**
 * The Share dialog of the encrypted kitchen plan (with two collaborators present), and what a
 * collaborator sees when the link lost its key.
 */
async function captureShare(browser, device) {
  const context = await browser.newContext({
    baseURL,
    viewport: device.viewport,
    deviceScaleFactor: device.deviceScaleFactor,
    isMobile: device.isMobile ?? false,
    hasTouch: device.isMobile ?? false,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  await withIdentity(context, AUTHOR);
  const page = await context.newPage();
  for (const title of SAMPLE_TITLES) await createDocument(page, title);
  await writeKitchenPlan(page);
  await page.locator('.sync-status__state', { hasText: /^Synced$/ }).waitFor();
  const editorPath = new URL(page.url()).pathname;
  const collaborators = await joinCollaborators(browser, await shareLinkPath(page));

  const files = [];
  for (const theme of THEMES) {
    await page.evaluate((value) => localStorage.setItem('mergeline:theme', value), theme);
    await page.goto(editorPath);
    await page.getByRole('textbox', { name: 'Document content' }).waitFor();
    await page.locator('.sync-status__state', { hasText: /^Synced$/ }).waitFor();
    await page.getByRole('button', { name: 'Share', exact: true }).click();
    await page.getByRole('dialog').waitFor();
    await settle(page);
    await showSyntheticKey(page);
    const shareFile = join(outDir, `share${device.name}-${theme}.png`);
    await page.screenshot({ path: shareFile });
    files.push(shareFile);

    // A collaborator whose link lost everything after the #.
    const keyless = await browser.newContext({
      baseURL,
      viewport: device.viewport,
      deviceScaleFactor: device.deviceScaleFactor,
      isMobile: device.isMobile ?? false,
      hasTouch: device.isMobile ?? false,
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
    });
    await keyless.addInitScript((value) => localStorage.setItem('mergeline:theme', value), theme);
    const locked = await keyless.newPage();
    await locked.goto(editorPath);
    await locked.getByRole('button', { name: 'Open document' }).click();
    await locked.getByRole('heading', { name: 'This document is end-to-end encrypted' }).waitFor();
    await settle(locked);
    const lockedFile = join(outDir, `locked${device.name}-${theme}.png`);
    await locked.screenshot({ path: lockedFile });
    files.push(lockedFile);
    await keyless.close();
  }
  for (const other of collaborators) await other.close();
  await context.close();
  return files;
}

/** Starts an in-memory relay that accepts the preview origin. */
async function startRelay() {
  const relay = run('pnpm', ['--filter', '@mergeline/relay', 'exec', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env,
      PORT: String(RELAY_PORT),
      HOST: '127.0.0.1',
      SQLITE_PATH: ':memory:',
      ALLOWED_ORIGINS: baseURL,
    },
  });
  await waitForServer(`${RELAY_URL}/healthz`);
  return relay;
}

function stop(child) {
  if (!child) return;
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/t', '/f']);
  else child.kill();
}

async function main() {
  mkdirSync(outDir, { recursive: true });
  let server;
  let relay;
  if (!externalUrl) {
    relay = await startRelay();
    await build();
    server = run(
      'pnpm',
      ['--filter', '@mergeline/web', 'preview', '--host', '127.0.0.1', '--port', String(PORT)],
      { env: { ...process.env, MERGELINE_RELAY_URL: RELAY_URL } },
    );
    await waitForServer(baseURL);
  }
  const browser = await chromium.launch({ headless: true });
  try {
    if (wanted('documents')) {
      for (const device of DEVICES) {
        for (const file of await capture(browser, device)) console.log(file);
      }
    }
    if (wanted('lab')) for (const file of await captureLab(browser)) console.log(file);
    if (wanted('timeline')) for (const file of await captureTimeline(browser)) console.log(file);
    if (wanted('compare')) for (const file of await captureCompare(browser)) console.log(file);
    if (wanted('engine')) for (const file of await captureEngine(browser)) console.log(file);
    if (wanted('benchmark')) for (const file of await captureBenchmark(browser)) console.log(file);
    if (wanted('share')) {
      for (const device of DEVICES) {
        for (const file of await captureShare(browser, device)) console.log(file);
      }
    }
  } finally {
    await browser.close();
    stop(server);
    stop(relay);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
