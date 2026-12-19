import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { createSharedDocument, editorContent } from './helpers';

const syncStatus = (page: Page) => page.locator('.sync-status__state');
const peers = (page: Page) => page.locator('.sync-status__peers');
const faces = (page: Page) => page.getByRole('group', { name: /in this document$/ });
const caret = (page: Page, name: string) =>
  page.locator(`.ml-editor .ml-caret:has(.ml-caret__flag[data-name="${name}"])`);

/** Selects the first occurrence of `text` in the editor, as a mouse drag would. */
async function select(page: Page, text: string) {
  await editorContent(page).click();
  await page.evaluate((needle) => {
    const root = document.querySelector('.ml-editor__content')!;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = (node as Text).data.indexOf(needle);
      if (index < 0) continue;
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + needle.length);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
      return;
    }
  }, text);
}

/** A browser profile with a stored presence identity. */
async function profile(browser: Browser, name: string, slot: string): Promise<BrowserContext> {
  const context = await browser.newContext();
  await context.addInitScript(
    (identity) => localStorage.setItem('mergeline:identity', JSON.stringify(identity)),
    { name, slot },
  );
  return context;
}

async function join(context: BrowserContext, path: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(path);
  await page.getByRole('button', { name: 'Open document' }).click();
  await expect(editorContent(page)).toBeVisible();
  await expect(syncStatus(page)).toHaveText('Synced');
  return page;
}

test('collaborators see each other: names, carets, selections, renames and departures', async ({
  browser,
}) => {
  const alice = await profile(browser, 'Alice', 'a');
  const a = await alice.newPage();
  const path = await createSharedDocument(a);
  await editorContent(a).click();
  await a.keyboard.type('Order the worktop before the fitters arrive.');
  await expect(syncStatus(a)).toHaveText('Synced');

  const bob = await profile(browser, 'Bob', 'b');
  const b = await join(bob, path);

  // Faces and the online count agree on both sides; "you" is the local face.
  await expect(faces(a).getByRole('img', { name: 'Bob' })).toBeVisible();
  await expect(faces(b).getByRole('img', { name: 'Alice' })).toBeVisible();
  await expect(a.getByRole('button', { name: /^You: Alice\./ })).toBeVisible();
  await expect(peers(a)).toHaveText('1 other online');
  await expect(faces(a)).toHaveAccessibleName('1 other person in this document');

  // Bob's caret and name flag appear in Alice's text, and Alice's in Bob's.
  await editorContent(b).click();
  await b.keyboard.press('Control+End');
  await expect(caret(a, 'Bob')).toBeVisible();
  await expect(caret(a, 'Bob')).toHaveAttribute('aria-hidden', 'true');
  await expect(caret(a, 'Bob')).toHaveClass(/ml-c-b/);
  await editorContent(a).click();
  await expect(caret(b, 'Alice')).toBeVisible();

  // A selection is drawn in the collaborator's colour.
  await select(b, 'the worktop');
  await expect(a.locator('.ml-editor .ml-sel.ml-c-b')).toHaveText('the worktop');

  // The flag fades once the caret rests; the caret itself stays.
  await expect(caret(a, 'Bob')).toHaveClass(/ml-caret--idle/, { timeout: 6000 });

  // A rename reaches the other side, on the face and on the caret, and is kept by the browser.
  await b.getByRole('button', { name: /^You: Bob\./ }).click();
  const name = b.getByRole('textbox', { name: 'Your name' });
  await name.fill('Robert');
  await b.getByRole('radio', { name: 'Violet' }).check();
  await name.press('Enter');
  await expect(b.getByRole('dialog')).toHaveCount(0);
  await expect(faces(a).getByRole('img', { name: 'Robert' })).toBeVisible();
  await expect(faces(a).getByRole('img', { name: 'Bob' })).toHaveCount(0);
  await editorContent(b).click();
  await b.keyboard.press('End');
  await expect(caret(a, 'Robert')).toHaveClass(/ml-c-c/);
  expect(await b.evaluate(() => localStorage.getItem('mergeline:identity'))).toBe(
    JSON.stringify({ name: 'Robert', slot: 'c' }),
  );

  // Closing Bob's browser removes him from Alice's faces, count and text.
  await bob.close();
  await expect(faces(a).getByRole('img', { name: 'Robert' })).toHaveCount(0);
  await expect(peers(a)).toHaveCount(0);
  await expect(a.locator('.ml-editor .ml-caret')).toHaveCount(0);
  await expect(faces(a)).toHaveAccessibleName('Only you in this document');

  await alice.close();
});

test('a collaborator who goes offline disappears and returns when back online', async ({
  browser,
}) => {
  const alice = await profile(browser, 'Alice', 'a');
  const a = await alice.newPage();
  const path = await createSharedDocument(a);
  await expect(syncStatus(a)).toHaveText('Synced');
  const bob = await profile(browser, 'Bob', 'b');
  const b = await join(bob, path);
  await expect(faces(a).getByRole('img', { name: 'Bob' })).toBeVisible();

  await bob.setOffline(true);
  await expect(syncStatus(b)).toHaveText('Offline');
  await expect(faces(a).getByRole('img', { name: 'Bob' })).toHaveCount(0);
  // Offline, Bob sees nobody else either.
  await expect(faces(b).getByRole('img', { name: 'Alice' })).toHaveCount(0);

  await bob.setOffline(false);
  await expect(syncStatus(b)).toHaveText('Synced', { timeout: 15_000 });
  await expect(faces(a).getByRole('img', { name: 'Bob' })).toBeVisible();
  await expect(faces(b).getByRole('img', { name: 'Alice' })).toBeVisible();

  await bob.close();
  await alice.close();
});
