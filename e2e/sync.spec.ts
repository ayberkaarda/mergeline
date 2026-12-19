import { expect, test, type Browser, type Page } from '@playwright/test';
import { createSharedDocument, editorContent, relayGate } from './helpers';

const syncStatus = (page: Page) => page.locator('.sync-status__state');
const peers = (page: Page) => page.locator('.sync-status__peers');

/** Opens a document by link in a fresh browser profile, as a collaborator would. */
async function join(browser: Browser, path: string) {
  const context = await browser.newContext();
  const relay = await relayGate(context);
  const page = await context.newPage();
  await page.goto(path);
  await page.getByRole('button', { name: 'Open document' }).click();
  await expect(editorContent(page)).toBeVisible();
  await expect(syncStatus(page)).toHaveText('Synced');
  return { context, page, relay };
}

async function typeAtEnd(page: Page, text: string) {
  await editorContent(page).click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(text);
}

test('two browsers converge after concurrent edits, offline edits and a late join', async ({
  browser,
}) => {
  const alice = await browser.newContext();
  const aliceRelay = await relayGate(alice);
  const a = await alice.newPage();
  const path = await createSharedDocument(a);
  await expect(syncStatus(a)).toHaveText('Synced');

  const { context: bob, page: b, relay: bobRelay } = await join(browser, path);
  await expect(peers(a)).toHaveText('1 other online');

  // A rename travels with the document.
  await a.getByRole('textbox', { name: 'Document title' }).fill('Shared notes');
  await a.getByRole('textbox', { name: 'Document title' }).press('Enter');
  await expect(b.getByRole('textbox', { name: 'Document title' })).toHaveValue('Shared notes');

  // Concurrent edits from both sides: neither sees the other's text before both have typed.
  // Otherwise one side could start typing right after the other's first letter, and the CRDT
  // would rightly order the two runs that begin there by client id, splitting that word.
  aliceRelay.hold();
  bobRelay.hold();
  await Promise.all([typeAtEnd(a, 'Alice was here. '), typeAtEnd(b, 'Bob too. ')]);
  await expect(editorContent(a)).not.toContainText('Bob');
  await expect(editorContent(b)).not.toContainText('Alice');
  aliceRelay.release();
  bobRelay.release();
  for (const page of [a, b]) {
    await expect(editorContent(page)).toContainText('Alice was here.');
    await expect(editorContent(page)).toContainText('Bob too.');
  }
  await expect(editorContent(b)).toHaveText((await editorContent(a).innerText()).trim());

  // Bob goes offline and keeps typing; Alice keeps typing too.
  await bob.setOffline(true);
  await expect(syncStatus(b)).toHaveText('Offline');
  await expect(peers(a)).toHaveCount(0);
  await typeAtEnd(b, 'Written offline. ');
  await typeAtEnd(a, 'Meanwhile online. ');
  await expect(editorContent(a)).not.toContainText('Written offline.');

  await bob.setOffline(false);
  await expect(syncStatus(b)).toHaveText('Synced', { timeout: 15_000 });
  for (const page of [a, b]) {
    await expect(editorContent(page)).toContainText('Written offline.');
    await expect(editorContent(page)).toContainText('Meanwhile online.');
  }
  const converged = (await editorContent(a).innerText()).trim();
  await expect(editorContent(b)).toHaveText(converged);

  // A late joiner gets everything from the relay.
  const { context: carol, page: c } = await join(browser, path);
  await expect(editorContent(c)).toHaveText(converged);

  await Promise.all([alice.close(), bob.close(), carol.close()]);
});
