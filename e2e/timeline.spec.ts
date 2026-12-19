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

test('replays a lab run from the start to the end', async ({ page }) => {
  await recordAndOpen(page);
  const ops = Number(await slider(page).getAttribute('aria-valuemax'));
  // A types "signed ", B types "tested ", erases "on " and types "by ": four operations.
  expect(ops).toBe(4);

  // It opens at the end: the text every client converged to.
  await expect(slider(page)).toHaveAttribute('aria-valuenow', String(ops));
  expect(await visibleText(page)).toContain('Ship the signed tested release by Friday.');
  await expect(replayed(page).locator('del')).toHaveText(['on ']);

  await slider(page).focus();
  await page.keyboard.press('Home');
  await expect(slider(page)).toHaveAttribute('aria-valuenow', '0');
  await expect(slider(page)).toHaveAttribute('aria-valuetext', /^00:00\.0, op 0 of 4$/);
  expect(await visibleText(page)).toContain('Ship the release on Friday.');
  await expect(page.locator('.tl-card')).toContainText('Starting content');

  // Middle: the first two operations, typed by A offline and by B online.
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(slider(page)).toHaveAttribute('aria-valuenow', '2');
  const middle = await visibleText(page);
  expect(middle).toContain('Ship the signed tested release on Friday.');
  await expect(page.locator('.tl-card')).toContainText(/Client [AB] inserted/);
  await expect(page.locator('.sc-legend')).toContainText('1 op');

  // One step back undoes one operation.
  await page.keyboard.press('ArrowLeft');
  await expect(slider(page)).toHaveAttribute('aria-valuenow', '1');
  const one = await visibleText(page);
  expect(one.includes('signed') !== one.includes('tested')).toBe(true);

  await page.keyboard.press('End');
  await expect(slider(page)).toHaveAttribute('aria-valuenow', String(ops));
  expect(await visibleText(page)).toContain('Ship the signed tested release by Friday.');

  // Deleted text can be hidden.
  await page.getByRole('checkbox', { name: 'Show deleted text' }).uncheck();
  await expect(replayed(page).locator('del')).toHaveCount(0);

  // The state at the playhead can be kept as a document of this browser.
  await slider(page).focus();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  await expect(slider(page)).toHaveAttribute('aria-valuenow', '1');
  const kept = await visibleText(page);
  await page.getByRole('button', { name: 'Save as document' }).click();
  await expect(page).toHaveURL(/\/d\/[A-Za-z0-9-]+$/);
  const editor = page.getByRole('textbox', { name: 'Document content' });
  await expect(editor).toContainText(kept.includes('signed') ? 'signed release' : 'tested release');
  await expect(editor).not.toContainText('by Friday');
});

test('scrubs with the pointer, plays and pauses, and steps by sync', async ({ page }) => {
  await recordAndOpen(page);
  const track = page.locator('.sc-lane__track').first();
  const box = await track.boundingBox();
  if (!box) throw new Error('no track');

  await page.mouse.click(box.x + 1, box.y + box.height / 2);
  await expect(slider(page)).toHaveAttribute('aria-valuenow', '0');
  expect(await visibleText(page)).toContain('Ship the release on Friday.');
  await page.mouse.click(box.x + box.width - 1, box.y + box.height / 2);
  await expect(slider(page)).toHaveAttribute('aria-valuenow', '4');

  // A's cable was cut: its lane shows the span, and one sync delivered its edit.
  await expect(page.locator('.sc-lane').first().locator('.sc-off')).toHaveCount(1);
  await expect(page.locator('.sc-syncline')).toHaveCount(1);

  // Step by sync: from the start, the next stop is the sync that delivered A's edit.
  await slider(page).focus();
  await page.keyboard.press('Home');
  await page.getByRole('button', { name: 'Step by sync' }).click();
  await page.getByRole('button', { name: 'Step forward' }).click();
  await expect(slider(page)).toHaveAttribute('aria-valuenow', '4');

  // Space at the end plays from the start; it moves on by itself, and Space pauses it.
  await slider(page).focus();
  await page.keyboard.press('End');
  await page.keyboard.press('Space');
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
  const now = async () => Number(await slider(page).getAttribute('aria-valuenow'));
  await expect.poll(now).toBeLessThan(4);
  await expect.poll(now, { timeout: 10_000 }).toBeGreaterThan(0);
  await page.keyboard.press('Space');
  await expect(page.getByRole('button', { name: 'Play' })).toBeVisible();
  const paused = await slider(page).getAttribute('aria-valuetext');
  await page.waitForTimeout(400);
  await expect(slider(page)).toHaveAttribute('aria-valuetext', paused ?? '');
});

test('says how to record when nothing was recorded', async ({ page }) => {
  await page.goto('/timeline');
  await expect(page.getByRole('heading', { name: 'Nothing recorded yet' })).toBeVisible();
  await page.getByRole('link', { name: 'Open the lab' }).click();
  await expect(page).toHaveURL(/\/lab$/);
});
