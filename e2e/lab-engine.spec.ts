import { expect, test, type Page } from '@playwright/test';
import { requireWasm } from './helpers';

const pane = (page: Page, letter: string) => page.getByRole('region', { name: `Client ${letter}` });
const field = (page: Page, letter: string) =>
  pane(page, letter).getByRole('textbox', { name: `Client ${letter} document` });
const badge = (page: Page) => page.locator('.ml-converge');
const engineButton = (page: Page, name: 'Yjs' | 'Mergeline CRDT') =>
  page.getByRole('group', { name: 'Engine' }).getByRole('button', { name: `${name} engine` });

test.describe.configure({ timeout: 90_000 });

/** Text of a Yjs client's editor, without other clients' caret flags. */
const editorText = (page: Page, letter: string) =>
  field(page, letter).evaluate((element) => {
    const copy = element.cloneNode(true) as HTMLElement;
    for (const caret of copy.querySelectorAll('.ml-caret')) caret.remove();
    return copy.textContent;
  });

/** Plays the selected scenario and waits for it to finish converged, after diverging. */
async function playToConverged(page: Page) {
  await page.getByRole('button', { name: 'Play scenario' }).click();
  await expect(badge(page)).toHaveAttribute('data-state', 'diverged', { timeout: 20_000 });
  await expect(page.getByRole('button', { name: 'Play scenario' })).toBeEnabled({
    timeout: 30_000,
  });
  await expect(badge(page)).toHaveAttribute('data-state', 'converged', { timeout: 20_000 });
  await expect(badge(page)).toContainText('Converged');
}

test('plays the same-sentence scenario to converged on both engines', async ({ page }) => {
  requireWasm();
  await page.goto('/lab');
  await expect(engineButton(page, 'Yjs')).toHaveAttribute('aria-pressed', 'true');
  await expect(badge(page)).toHaveAttribute('data-state', 'converged', { timeout: 20_000 });
  await playToConverged(page);
  const merged = 'Ship the signed tested release by Friday.';
  expect(await editorText(page, 'A')).toContain(merged);
  expect(await editorText(page, 'B')).toBe(await editorText(page, 'A'));

  await engineButton(page, 'Mergeline CRDT').click();
  await expect(page).toHaveURL(/\/lab\?engine=mergeline$/);
  await expect(page.getByText('Mergeline CRDT, plain text only.')).toBeVisible();
  // Plain text: one line per heading, paragraph and list item.
  await expect(field(page, 'A')).toHaveValue(/^Release checklist\nShip the release on Friday\./);
  await expect(badge(page)).toHaveAttribute('data-state', 'converged', { timeout: 20_000 });
  // The timeline replays Yjs runs only.
  await expect(page.getByRole('button', { name: 'Open in timeline' })).toHaveCount(0);

  await playToConverged(page);
  await expect(field(page, 'A')).toHaveValue(new RegExp(merged));
  expect(await field(page, 'B').inputValue()).toBe(await field(page, 'A').inputValue());
  await expect(pane(page, 'A').locator('.lab-pane__queue')).toHaveText('synced');
  await expect(pane(page, 'B').locator('.lab-pane__queue')).toHaveText('synced');

  // The inspector reads the WebAssembly document: runs with ids, origins and tombstones.
  const inspector = page.getByRole('region', { name: 'Inspector' });
  await expect(inspector.getByRole('tab', { name: /^Items/ })).toBeVisible();
  await expect(inspector.locator('.ml-item[data-variant="tombstone"]').first()).toBeVisible();
  await expect(inspector).toContainText('Op log and Delete set read Yjs internals');
});

test('typing in one Mergeline client reaches the other, also after a cut', async ({ page }) => {
  requireWasm();
  await page.goto('/lab?engine=mergeline');
  await expect(badge(page)).toHaveAttribute('data-state', 'converged', { timeout: 20_000 });

  await field(page, 'A').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' Typed by A.');
  await expect(field(page, 'B')).toHaveValue(/Typed by A\.$/, { timeout: 10_000 });

  await pane(page, 'B').getByRole('switch').click();
  await expect(pane(page, 'B').getByRole('switch')).toHaveAttribute('data-state', 'offline');
  await field(page, 'B').click();
  await page.keyboard.press('Control+Home');
  await page.keyboard.type('Offline B: ');
  await expect(badge(page)).toHaveAttribute('data-state', 'diverged', { timeout: 10_000 });
  await expect(field(page, 'A')).not.toHaveValue(/Offline B/);

  await pane(page, 'B').getByRole('switch').click();
  await expect(badge(page)).toHaveAttribute('data-state', 'converged', { timeout: 20_000 });
  await expect(field(page, 'A')).toHaveValue(/^Offline B: Release checklist/);
  await expect(field(page, 'A')).toHaveValue(/Typed by A\.$/);
  expect(await field(page, 'B').inputValue()).toBe(await field(page, 'A').inputValue());
});
