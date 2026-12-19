import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { createSharedDocument, editorContent } from './helpers';

const IDENTITY_KEY = 'mergeline:identity';
const syncStatus = (page: Page) => page.locator('.sync-status__state');
const faces = (page: Page) => page.getByRole('group', { name: /in this document$/ });
const face = (page: Page, name: string) => faces(page).getByRole('img', { name });
const you = (page: Page, name: string) =>
  page.getByRole('button', { name: new RegExp(`^You: ${name}\\.`) });

/** A browser profile whose identity is stored once, before its first page loads. */
async function profile(browser: Browser, name: string, slot: string): Promise<BrowserContext> {
  const context = await browser.newContext();
  await context.addInitScript(
    ([key, identity]) => {
      if (localStorage.getItem(key) === null) localStorage.setItem(key, identity);
    },
    [IDENTITY_KEY, JSON.stringify({ name, slot })] as const,
  );
  return context;
}

async function open(page: Page, path: string): Promise<Page> {
  await page.goto(path);
  // A document this browser already holds opens directly; another one asks first.
  const ask = page.getByRole('button', { name: 'Open document' });
  await expect(editorContent(page).or(ask)).toBeVisible();
  if (await ask.isVisible()) await ask.click();
  await expect(editorContent(page)).toBeVisible();
  await expect(syncStatus(page)).toHaveText('Synced');
  return page;
}

const join = async (context: BrowserContext, path: string) => open(await context.newPage(), path);

test('two tabs of one browser rename and recolour without undoing each other', async ({
  browser,
}) => {
  const alice = await profile(browser, 'Alice', 'a');
  const first = await alice.newPage();
  const path = await createSharedDocument(first);
  const second = await join(alice, path);
  const bob = await profile(browser, 'Bob', 'b');
  const b = await join(bob, path);
  await expect(face(b, 'Alice')).toHaveCount(2);

  // The second tab has its form open when the first one renames.
  await you(second, 'Alice').click();
  await you(first, 'Alice').click();
  await first.getByRole('textbox', { name: 'Your name' }).fill('Ann');
  await first.getByRole('textbox', { name: 'Your name' }).press('Enter');
  // Its untouched field follows; a colour picked there keeps the new name.
  await expect(second.getByRole('textbox', { name: 'Your name' })).toHaveValue('Ann');
  await second.getByRole('radio', { name: 'Cyan' }).check();
  await second.keyboard.press('Escape');

  for (const tab of [first, second]) {
    await expect(you(tab, 'Ann')).toBeVisible();
    await expect(you(tab, 'Ann').locator('.ml-client')).toHaveClass(/ml-c-d/);
  }
  expect(await first.evaluate((key) => localStorage.getItem(key), IDENTITY_KEY)).toBe(
    JSON.stringify({ name: 'Ann', slot: 'd' }),
  );
  await expect(face(b, 'Ann')).toHaveCount(2);
  await expect(face(b, 'Alice')).toHaveCount(0);
  for (const chip of await face(b, 'Ann').all()) await expect(chip).toHaveClass(/ml-c-d/);

  await bob.close();
  await alice.close();
});

test('switching documents withdraws presence from the one left behind', async ({ browser }) => {
  const alice = await profile(browser, 'Alice', 'a');
  const a = await alice.newPage();
  const first = await createSharedDocument(a);
  const bob = await profile(browser, 'Bob', 'b');
  const b = await join(bob, first);
  await expect(face(b, 'Alice')).toBeVisible();

  // In-app navigation, no page unload: the document closes and its presence goes with it,
  // well before any timeout would remove it.
  await a.getByRole('link', { name: 'Back to documents' }).click();
  await expect(face(b, 'Alice')).toHaveCount(0, { timeout: 3_000 });
  await a.getByRole('button', { name: 'New document' }).click();
  await expect(editorContent(a)).toBeVisible();
  await expect(face(b, 'Alice')).toHaveCount(0);
  await expect(faces(a)).toHaveAccessibleName('Only you in this document');

  // Back in the first document: present once, with a new session and no leftover.
  await a.goBack();
  await a.goBack();
  // The key left the address bar when the link was opened.
  await expect(a).toHaveURL(new RegExp(`${first.split('#')[0]}$`));
  await expect(face(b, 'Alice')).toHaveCount(1);
  await expect(face(a, 'Bob')).toHaveCount(1);

  await bob.close();
  await alice.close();
});

test('presence is withdrawn on pagehide and announced again on pageshow', async ({ browser }) => {
  const alice = await profile(browser, 'Alice', 'a');
  const a = await alice.newPage();
  const path = await createSharedDocument(a);
  const bob = await profile(browser, 'Bob', 'b');
  const b = await join(bob, path);
  await expect(face(a, 'Bob')).toBeVisible();

  // As when the page enters the back-forward cache: the connection stays, the state goes.
  await b.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })),
  );
  await expect(face(a, 'Bob')).toHaveCount(0, { timeout: 3_000 });
  await expect(syncStatus(b)).toHaveText('Synced');

  await b.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
  );
  await expect(face(a, 'Bob')).toHaveCount(1);

  await bob.close();
  await alice.close();
});

test('a collaborator whose presence is not renewed for 30 s disappears until it is', async ({
  browser,
}) => {
  const alice = await profile(browser, 'Alice', 'a');
  const a = await alice.newPage();
  await a.clock.install();
  const path = await createSharedDocument(a);
  await editorContent(a).click();
  await a.keyboard.type('Measure twice.');
  await expect(syncStatus(a)).toHaveText('Synced');

  const bob = await profile(browser, 'Bob', 'b');
  const b = await bob.newPage();
  await b.clock.install();
  await open(b, path);
  await editorContent(b).click();
  await b.keyboard.press('End');
  const caret = a.locator('.ml-editor .ml-caret');
  await expect(face(a, 'Bob')).toBeVisible();
  await expect(caret).toHaveCount(1);

  // Nothing arrives from Bob while Alice's clock moves past the timeout.
  await a.clock.fastForward(29_000);
  await expect(face(a, 'Bob')).toBeVisible();
  await expect(caret).toHaveCount(1);
  await a.clock.fastForward(2_000);
  await expect(face(a, 'Bob')).toHaveCount(0);
  await expect(caret).toHaveCount(0);

  // Bob's next renewal (his awareness renews an unchanged state every 15 s) brings him back,
  // face and caret.
  await b.clock.fastForward(16_000);
  await expect(face(a, 'Bob')).toBeVisible();
  await expect(caret).toHaveCount(1);

  await bob.close();
  await alice.close();
});
