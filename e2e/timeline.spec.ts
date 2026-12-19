import { expect, test, type Page } from '@playwright/test';

// A lab scenario plays for several seconds of real time before it can be replayed.
test.describe.configure({ timeout: 90_000 });

const slider = (page: Page) => page.getByRole('slider', { name: 'Playhead' });
const replayed = (page: Page) => page.getByRole('article', { name: 'Replayed document' });

/** Visible text of the replayed document: deleted text and the playhead flag left out. */
const visibleText = (page: Page) =>
  replayed(page).evaluate((element) => {
    const copy = element.cloneNode(true) as HTMLElement;
    for (const hidden of copy.querySelectorAll('del, .tl-flag, .tl-gone')) hidden.remove();
    return (copy.textContent ?? '').replace(/\s+/g, ' ').trim();
  });

/** Plays the "same sentence" scenario to the end and opens its recording in the timeline. */
async function recordAndOpen(page: Page) {
  await page.goto('/lab');
  await expect(page.locator('.ml-converge')).toHaveAttribute('data-state', 'converged');
  await page.getByRole('button', { name: 'Play scenario' }).click();
  await expect(page.getByRole('button', { name: 'Playing scenario' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play scenario' })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.locator('.ml-converge')).toHaveAttribute('data-state', 'converged', {
    timeout: 30_000,
  });
  await page.getByRole('button', { name: 'Open in timeline' }).click();
  await expect(page).toHaveURL(/\/timeline$/);
  await expect(page.getByRole('link', { name: 'Timeline' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(slider(page)).toBeVisible();
}

/** The slider's value text: `00:01.2, op 2 of 4: Client B inserted`. */
const valueText = async (page: Page) => (await slider(page).getAttribute('aria-valuetext')) ?? '';
const opNumber = async (page: Page) => Number(/op (\d+) of/.exec(await valueText(page))?.[1]);
const opTotal = async (page: Page) => Number(/ of (\d+)/.exec(await valueText(page))?.[1]);
/** Playhead time in milliseconds, and the end of the recording. */
const playheadMs = async (page: Page) => Number(await slider(page).getAttribute('aria-valuenow'));
const endMs = async (page: Page) => Number(await slider(page).getAttribute('aria-valuemax'));

test('replays a lab run from the start to the end', async ({ page }) => {
  await recordAndOpen(page);
  // A types "signed ", B types "tested ", erases "on " and types "by ": four operations.
  expect(await opTotal(page)).toBe(4);

  // It opens at the end: the text every client converged to.
  await expect.poll(() => opNumber(page)).toBe(4);
  await expect.poll(() => playheadMs(page)).toBe(await endMs(page));
  await expect.poll(() => visibleText(page)).toContain('Ship the signed tested release by Friday.');
  await expect(replayed(page).locator('del')).toHaveText(['on ']);

  await slider(page).focus();
  await page.keyboard.press('Home');
  await expect(slider(page)).toHaveAttribute('aria-valuenow', '0');
  await expect(slider(page)).toHaveAttribute('aria-valuetext', /^00:00\.0, op 0 of 4$/);
  await expect.poll(() => visibleText(page)).toContain('Ship the release on Friday.');
  await expect(page.locator('.tl-card')).toContainText('Starting content');

  // Stepping by operation stops where one is complete. A and B typed at the same time: after
  // two stops both words are in.
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(slider(page)).toHaveAttribute(
    'aria-valuetext',
    /, op \d of 4: Client [AB] inserted$/,
  );
  await expect.poll(() => visibleText(page)).toContain('Ship the signed tested release on Friday.');
  await expect(page.locator('.sc-legend')).toContainText('1 op');

  // One step back: only one of the two words is complete.
  const both = await valueText(page);
  await page.keyboard.press('ArrowLeft');
  await expect.poll(() => valueText(page)).not.toBe(both);
  const one = await visibleText(page);
  expect(one.includes('signed') !== one.includes('tested')).toBe(true);
  await expect.poll(() => playheadMs(page)).toBeGreaterThan(0);

  await page.keyboard.press('End');
  await expect.poll(() => opNumber(page)).toBe(4);
  await expect.poll(() => visibleText(page)).toContain('Ship the signed tested release by Friday.');

  // Deleted text can be hidden.
  await page.getByRole('checkbox', { name: 'Show deleted text' }).uncheck();
  await expect(replayed(page).locator('del')).toHaveCount(0);

  // The state at the playhead can be kept as a document of this browser.
  await slider(page).focus();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  await expect(slider(page)).toHaveAttribute('aria-valuetext', /, op [1-4] of 4: /);
  const line = /Ship the .*? Friday\./.exec(await visibleText(page))?.[0];
  expect(line).toBeDefined();
  await page.getByRole('button', { name: 'Save as document' }).click();
  await expect(page).toHaveURL(/\/d\/[A-Za-z0-9-]+$/);
  const editor = page.getByRole('textbox', { name: 'Document content' });
  await expect(editor).toContainText(line ?? '');
  await expect(editor).not.toContainText('by Friday');
});

test('scrubs with the pointer, plays and pauses, and steps to the sync', async ({ page }) => {
  await recordAndOpen(page);
  const track = page.locator('.sc-lane__track').first();
  const box = await track.boundingBox();
  if (!box) throw new Error('no track');

  await page.mouse.click(box.x + 1, box.y + box.height / 2);
  await expect.poll(() => opNumber(page)).toBe(0);
  await expect.poll(() => visibleText(page)).toContain('Ship the release on Friday.');
  await page.mouse.click(box.x + box.width - 1, box.y + box.height / 2);
  await expect.poll(() => opNumber(page)).toBe(4);

  // A's cable was cut: its lane shows the span, and one sync delivered its edit.
  await expect(page.locator('.sc-lane').first().locator('.sc-off')).toHaveCount(1);
  await expect(page.locator('.sc-syncline')).toHaveCount(1);
  const syncAt = Number(await page.locator('.sc-syncline').getAttribute('data-at'));

  // Step by sync: from the start, the next stop is the moment A's edit reached the relay, with
  // A's typing in and nothing of B's later "by " yet.
  await slider(page).focus();
  await page.keyboard.press('Home');
  await page.getByRole('button', { name: 'Step by sync' }).click();
  await page.getByRole('button', { name: 'Step forward' }).click();
  await expect.poll(() => playheadMs(page)).toBe(syncAt);
  expect(syncAt).toBeLessThan(await endMs(page));
  await expect.poll(() => visibleText(page)).toContain('signed');
  await page.getByRole('button', { name: 'Step forward' }).click();
  await expect.poll(() => playheadMs(page)).toBe(await endMs(page));

  // Space at the end plays from the start; it moves on by itself, and Space pauses it.
  await slider(page).focus();
  await page.keyboard.press('End');
  await page.keyboard.press('Space');
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
  const end = await endMs(page);
  await expect.poll(() => playheadMs(page)).toBeLessThan(end);
  await expect.poll(() => playheadMs(page), { timeout: 10_000 }).toBeGreaterThan(0);
  await page.keyboard.press('Space');
  await expect(page.getByRole('button', { name: 'Play' })).toBeVisible();
  const paused = await valueText(page);
  await page.waitForTimeout(400);
  await expect(slider(page)).toHaveAttribute('aria-valuetext', paused);
});

test('steps through several syncs at the times they happened', async ({ page }) => {
  await page.goto('/lab');
  const converged = () =>
    expect(page.locator('.ml-converge')).toHaveAttribute('data-state', 'converged', {
      timeout: 30_000,
    });
  await converged();
  const pane = (letter: string) => page.getByRole('region', { name: `Client ${letter}` });
  const cable = (letter: string) => pane(letter).getByRole('switch').click();
  const type = async (letter: string, text: string) => {
    await pane(letter)
      .getByRole('textbox', { name: `Client ${letter} document` })
      .click();
    await page.keyboard.press('Control+End');
    await page.keyboard.type(text, { delay: 30 });
  };
  // Two offline stretches, one per client, each synced after its cable is plugged back in.
  await cable('B');
  await type('B', ' Notes go out on Monday.');
  await cable('B');
  await converged();
  await cable('A');
  await type('A', ' Tag the build first.');
  await cable('A');
  await converged();
  await page.getByRole('button', { name: 'Open in timeline' }).click();
  await expect(slider(page)).toBeVisible();

  const lines = page.locator('.sc-syncline');
  await expect(lines).toHaveCount(2);
  const syncs = (await lines.evaluateAll((all) => all.map((line) => line.dataset.at))).map(Number);
  expect(syncs[0]).toBeLessThan(syncs[1] ?? 0);

  await slider(page).focus();
  await page.keyboard.press('Home');
  await page.getByRole('button', { name: 'Step by sync' }).click();
  const forward = page.getByRole('button', { name: 'Step forward' });
  // The first sync has B's sentence in and nothing of A's.
  await forward.click();
  await expect.poll(() => playheadMs(page)).toBe(syncs[0]);
  await expect.poll(() => visibleText(page)).toContain('Notes go out on Monday.');
  await expect.poll(() => visibleText(page)).not.toContain('Tag the build');
  await forward.click();
  await expect.poll(() => playheadMs(page)).toBe(syncs[1]);
  await expect.poll(() => visibleText(page)).toContain('Tag the build first.');
  await forward.click();
  await expect.poll(() => playheadMs(page)).toBe(await endMs(page));
  await page.getByRole('button', { name: 'Step back' }).click();
  await expect.poll(() => playheadMs(page)).toBe(syncs[1]);
});

test('says how to record when nothing was recorded', async ({ page }) => {
  await page.goto('/timeline');
  await expect(page.getByRole('heading', { name: 'Nothing recorded yet' })).toBeVisible();
  await page.getByRole('link', { name: 'Open the lab' }).click();
  await expect(page).toHaveURL(/\/lab$/);
});
