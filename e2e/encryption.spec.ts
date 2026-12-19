import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { createSharedDocument, editorContent, shareLink } from './helpers';

const syncStatus = (page: Page) => page.locator('.sync-status__state');
const MARKER = 'tangerine-quokka-7731';
const NAME = 'Henrietta';

/**
 * Records every WebSocket frame between the pages of a context and the relay, so a test can
 * check what the relay was given.
 */
async function recordRelay(context: BrowserContext) {
  const frames: Buffer[] = [];
  await context.routeWebSocket(/\/rooms\//, (page) => {
    const relay = page.connectToServer();
    page.onMessage((message) => {
      frames.push(Buffer.from(message));
      relay.send(message);
    });
    relay.onMessage((message) => {
      frames.push(Buffer.from(message));
      page.send(message);
    });
  });
  return frames;
}

async function profile(browser: Browser, name?: string) {
  const context = await browser.newContext();
  if (name) {
    await context.addInitScript(
      (value) => {
        localStorage.setItem('mergeline:identity', JSON.stringify(value));
      },
      { name, slot: 'b' },
    );
  }
  return context;
}

/** Opens a link in a fresh page of `context`, confirming the local copy. */
async function openLink(context: BrowserContext, link: string) {
  const page = await context.newPage();
  await page.goto(link);
  await page.getByRole('button', { name: 'Open document' }).click();
  return page;
}

test('two browsers share an encrypted document; the relay sees only ciphertext', async ({
  browser,
}) => {
  const alice = await profile(browser, NAME);
  const aliceFrames = await recordRelay(alice);
  const a = await alice.newPage();
  const link = await createSharedDocument(a);
  await expect(a.locator('.ml-lock')).toHaveText('End-to-end encrypted');
  await expect(syncStatus(a)).toHaveText('Synced');

  const bob = await profile(browser);
  const bobFrames = await recordRelay(bob);
  const b = await openLink(bob, link);
  // The key leaves the address bar as soon as the page has it.
  expect(new URL(b.url()).hash).toBe('');
  await expect(editorContent(b)).toBeVisible();
  await expect(syncStatus(b)).toHaveText('Synced');

  await editorContent(a).click();
  await a.keyboard.type(`Alice says ${MARKER}. `);
  await expect(editorContent(b)).toContainText(MARKER);
  await editorContent(b).click();
  await b.keyboard.press('Control+End');
  await b.keyboard.type('Bob answers.');
  await expect(editorContent(a)).toContainText('Bob answers.');
  await expect(editorContent(b)).toHaveText((await editorContent(a).innerText()).trim());
  // Presence works, names included, though the relay never reads them.
  await expect(
    b.getByRole('group', { name: /in this document$/ }).getByRole('img', { name: NAME }),
  ).toBeVisible();

  const frames = [...aliceFrames, ...bobFrames];
  expect(frames.length).toBeGreaterThan(10);
  for (const frame of frames) {
    expect(frame.includes(MARKER)).toBe(false);
    expect(frame.includes('Bob answers')).toBe(false);
    expect(frame.includes(NAME)).toBe(false);
  }
  await alice.close();
  await bob.close();
});

test('a link without its key shows a locked document, never its content', async ({ browser }) => {
  const alice = await browser.newContext();
  const a = await alice.newPage();
  const link = await createSharedDocument(a);
  await editorContent(a).click();
  await a.keyboard.type(MARKER);
  await expect(syncStatus(a)).toHaveText('Synced');

  const eve = await browser.newContext();
  const e = await openLink(eve, link.split('#')[0]!);
  await expect(
    e.getByRole('heading', { name: 'This document is end-to-end encrypted' }),
  ).toBeVisible();
  await expect(e.locator('.ml-lock')).toHaveText('Key missing');
  await expect(editorContent(e)).toHaveCount(0);
  await expect(e.getByText(MARKER)).toHaveCount(0);

  // Pasting the full link unlocks it.
  await e.getByLabel('Full link or key').fill(new URL(link, 'http://x.test').href);
  await e.getByRole('button', { name: 'Unlock' }).click();
  await expect(editorContent(e)).toContainText(MARKER);
  await alice.close();
  await eve.close();
});

test('rotating the key locks out the old link and keeps the document for the new one', async ({
  browser,
}) => {
  const alice = await browser.newContext();
  const a = await alice.newPage();
  const oldLink = await createSharedDocument(a);
  await editorContent(a).click();
  await a.keyboard.type('Written before the rotation.');
  await expect(syncStatus(a)).toHaveText('Synced');

  const bob = await browser.newContext();
  const b = await openLink(bob, oldLink);
  await expect(editorContent(b)).toContainText('before the rotation');

  await a.getByRole('button', { name: 'Share', exact: true }).click();
  const dialog = a.getByRole('dialog');
  const fingerprint = await dialog.locator('.share-dialog__fingerprint').textContent();
  await dialog.getByRole('button', { name: 'Rotate key' }).click();
  await dialog.getByRole('button', { name: 'Rotate now' }).click();
  await expect(dialog.getByText('Key rotated.')).toBeVisible();
  await expect(dialog.locator('.share-dialog__fingerprint')).not.toHaveText(fingerprint ?? '');
  await dialog.getByRole('button', { name: 'Done' }).click();
  const newLink = await shareLink(a);
  expect(newLink).not.toBe(oldLink);

  // Bob was connected with the old key: the relay closed his session.
  await expect(
    b.getByRole('heading', { name: 'This key does not open the document' }),
  ).toBeVisible();
  await expect(editorContent(b)).toHaveCount(0);

  await editorContent(a).click();
  await a.keyboard.press('Control+End');
  await a.keyboard.type(' And after it.');
  await expect(syncStatus(a)).toHaveText('Synced');

  const carol = await browser.newContext();
  const stale = await openLink(carol, oldLink);
  await expect(
    stale.getByRole('heading', { name: 'This key does not open the document' }),
  ).toBeVisible();

  const dave = await browser.newContext();
  const fresh = await openLink(dave, newLink);
  await expect(editorContent(fresh)).toContainText('Written before the rotation. And after it.');
  for (const context of [alice, bob, carol, dave]) await context.close();
});
