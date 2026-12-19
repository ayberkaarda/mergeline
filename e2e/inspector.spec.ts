import { expect, test, type Page } from '@playwright/test';

const pane = (page: Page, letter: string) => page.getByRole('region', { name: `Client ${letter}` });
const editor = (page: Page, letter: string) =>
  pane(page, letter).getByRole('textbox', { name: `Client ${letter} document` });
const cable = (page: Page, letter: string) => pane(page, letter).getByRole('switch');
const badge = (page: Page) => page.locator('.ml-converge');
const inspector = (page: Page) => page.getByRole('region', { name: 'Inspector' });
const tab = (page: Page, name: string) =>
  inspector(page).getByRole('tab', { name: new RegExp(`^${name}`) });
const follow = (page: Page, name: string) =>
  inspector(page).getByRole('radiogroup', { name: 'Follow' }).getByRole('radio', { name });

// Simulated latency and reconnect backoff make these runs longer than the default budget.
test.describe.configure({ timeout: 90_000 });

async function openLab(page: Page) {
  await page.goto('/lab');
  await expect(page.getByRole('heading', { name: 'Lab' })).toBeVisible();
  await expect(badge(page)).toHaveAttribute('data-state', 'converged', { timeout: 20_000 });
}

async function setCable(page: Page, letter: string, plugged: boolean) {
  const control = cable(page, letter);
  if ((await control.getAttribute('aria-checked')) !== String(plugged)) await control.click();
  await expect(control).toHaveAttribute('aria-checked', String(plugged));
}

test('the same-sentence scenario shows the decisive item and the client-id rule', async ({
  page,
}) => {
  await openLab(page);
  await page.getByRole('button', { name: 'Play scenario' }).click();
  await expect(page.getByRole('button', { name: 'Playing scenario' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play scenario' })).toBeEnabled({
    timeout: 30_000,
  });
  await expect(badge(page)).toHaveAttribute('data-state', 'converged', { timeout: 20_000 });

  // The op log marks the insert that the rule placed.
  await expect(inspector(page).locator('tr[data-decisive]')).toContainText('B:0–6', {
    timeout: 20_000,
  });

  for (const letter of ['A', 'B']) {
    await follow(page, `Client ${letter}`).click();
    await tab(page, 'Items').click();
    const card = inspector(page).getByRole('region', { name: /comes before/ });
    await expect(card).toHaveAccessibleName('Why “signed” comes before “tested”');
    await expect(card).toContainText('1873 < 4120 → A left of B');
    await expect(card).toHaveAttribute('data-decisive', 'B:0–6');
    const decisive = inspector(page).locator('.ml-item[data-variant="decisive"]');
    await expect(decisive).toHaveCount(1);
    await expect(decisive).toContainText('tested');
    await expect(decisive).toContainText('B:0–6');
    // B's deletion of "on " stays in the list as a tombstone.
    await expect(inspector(page).locator('.ml-item[data-variant="tombstone"]')).toContainText('on');
  }
});

test('switching whom to follow changes the clock comparison', async ({ page }) => {
  await openLab(page);
  await setCable(page, 'A', false);
  await editor(page, 'B').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(' xyz');
  await expect(pane(page, 'B').locator('.lab-pane__queue')).toHaveText('synced', {
    timeout: 10_000,
  });

  // Tabs move with the arrow keys.
  await tab(page, 'Op log').click();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(tab(page, 'Clocks')).toHaveAttribute('aria-selected', 'true');
  await expect(tab(page, 'Clocks')).toBeFocused();

  const row = (letter: string) =>
    inspector(page).getByRole('row', { name: new RegExp(`^Client ${letter}`) });
  await follow(page, 'Client A').click();
  await expect(row('A')).toContainText('followed');
  await expect(row('B')).toContainText(/has B:0–\d+ that Client A lacks/);

  // The follow control is a radio group: the arrow key picks the next party.
  await follow(page, 'Client A').press('ArrowRight');
  await expect(follow(page, 'Client B')).toHaveAttribute('aria-checked', 'true');
  await expect(row('B')).toContainText('followed');
  await expect(row('A')).toContainText(/lacks B:0–\d+/);
  await expect(row('A')).not.toContainText('followed');

  await setCable(page, 'A', true);
  await expect(badge(page)).toHaveAttribute('data-state', 'converged', { timeout: 20_000 });
  await expect(row('A')).toContainText('same state');
});

test('with four clients the inspector is a bar that expands', async ({ page }) => {
  await openLab(page);
  await page.getByRole('button', { name: '4', exact: true }).click();
  await expect(pane(page, 'D')).toBeVisible();

  const bar = inspector(page);
  await expect(bar.getByRole('tablist')).toHaveCount(0);
  const box = await bar.boundingBox();
  expect(Math.round(box?.height ?? 0)).toBe(40);

  await bar.getByRole('button', { name: 'Expand' }).click();
  await expect(tab(page, 'Op log')).toHaveAttribute('aria-selected', 'true');
  await expect(inspector(page).getByRole('radiogroup', { name: 'Follow' })).toContainText(
    'ABCDRelay',
  );
  await tab(page, 'Clocks').click();
  await expect(inspector(page).getByRole('row', { name: /^Client D/ })).toBeVisible();

  await inspector(page).getByRole('button', { name: 'Collapse inspector' }).click();
  await expect(inspector(page).getByRole('button', { name: 'Expand' })).toBeVisible();
});
