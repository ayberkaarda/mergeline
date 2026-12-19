import { expect, test, type Page } from '@playwright/test';
import {
  compareScenario,
  randomScenario,
  scenarios,
  type Comparison,
  type RunResult,
} from '../packages/ot/src/index.js';

/** The table's raw numbers, as the page shows them (`data-value`), per row key and engine. */
const MEASURES: Record<string, (run: RunResult) => number | null> = {
  messages: (run) => run.messages.count,
  bytes: (run) => run.messages.bytes,
  'server-transforms': (run) => run.serverWork.transforms,
  'server-operations': (run) => run.serverWork.operations,
  'client-transforms': (run) => run.clientTransforms,
  connections: (run) => run.connections,
  dropped: (run) => run.dropped,
  'converged-at': (run) => run.convergedAt,
};

const OT = 'Operational transformation';
const CRDT = 'CRDT (Yjs, YATA)';

const table = (page: Page) => page.getByRole('table', { name: 'Measured in this run' });
const picker = (page: Page) => page.getByRole('radiogroup', { name: 'Scenario' });
const column = (page: Page, name: string) => page.getByRole('list', { name, exact: true });
const seedField = (page: Page) => page.getByRole('textbox', { name: 'Seed' });

async function expectTable(page: Page, expected: Comparison) {
  for (const [key, measure] of Object.entries(MEASURES)) {
    for (const engine of ['ot', 'crdt'] as const) {
      const cell = table(page).locator(`tr[data-row="${key}"] td[data-engine="${engine}"]`);
      const value = measure(expected[engine]);
      if (value === null) await expect(cell).not.toHaveAttribute('data-value');
      else await expect(cell, `${key} ${engine}`).toHaveAttribute('data-value', String(value));
    }
  }
}

test('the navigation opens the comparison', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'OT vs CRDT' }).click();
  await expect(page).toHaveURL(/\/compare$/);
  await expect(page.getByRole('heading', { level: 1, name: 'OT vs CRDT' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'OT vs CRDT' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(picker(page).getByRole('radio')).toHaveCount(scenarios.length + 1);
  await expect(picker(page).getByRole('radio', { name: scenarios[0]!.title })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  for (const name of [OT, CRDT]) {
    await expect(page.getByRole('heading', { level: 2, name, exact: true })).toBeVisible();
  }
  await expect(table(page).getByRole('columnheader')).toHaveText(['Measure', 'OT', 'CRDT']);
  await expect(table(page).getByRole('rowheader').first()).toContainText('Messages');
});

test('every built-in scenario shows what the engines measure', async ({ page }) => {
  await page.goto('/compare');
  for (const scenario of scenarios) {
    await picker(page).getByRole('radio', { name: scenario.title }).click();
    await expect(page).toHaveURL(new RegExp(`scenario=${scenario.id}$`));
    const expected = compareScenario(scenario);
    await expectTable(page, expected);
    for (const [name, run] of [
      [OT, expected.ot],
      [CRDT, expected.crdt],
    ] as const) {
      // One list item per step; at the end of the run every step is shown.
      const count = await column(page, name).getByRole('listitem').count();
      expect(count).toBeGreaterThan(0);
      await expect(page.getByTestId(`${run.engine}-step-count`)).toHaveText(`${count} steps`);
      await expect(page.getByTestId(`${run.engine}-result`)).toContainText(
        run.converged ? 'Converged' : 'Diverged',
      );
    }
    await expect(page.getByTestId('ot-result')).toContainText(expected.ot.serverText.trim());
  }
});

test('the picker is a radio group driven by the keyboard', async ({ page }) => {
  await page.goto('/compare');
  const first = picker(page).getByRole('radio', { name: scenarios[0]!.title });
  await first.focus();
  await page.keyboard.press('ArrowRight');
  const second = picker(page).getByRole('radio', { name: scenarios[1]!.title });
  await expect(second).toBeFocused();
  await expect(second).toHaveAttribute('aria-checked', 'true');
  await expectTable(page, compareScenario(scenarios[1]!));
  // One tab stop: only the checked option is in the tab order.
  await expect(first).toHaveAttribute('tabindex', '-1');
  await page.keyboard.press('End');
  const random = picker(page).getByRole('radio', { name: 'Random: scenario from a seed' });
  await expect(random).toBeFocused();
  await expect(seedField(page)).toHaveValue('42');
  await expectTable(page, compareScenario(randomScenario(42)));
  await page.keyboard.press('Home');
  await expect(first).toBeFocused();
  await expect(first).toHaveAttribute('aria-checked', 'true');
  await expect(seedField(page)).toHaveCount(0);
});

test('a random seed reproduces the same run', async ({ page }) => {
  await page.goto('/compare?scenario=random&seed=42');
  await seedField(page).fill('1234');
  await expect(page).toHaveURL(/scenario=random&seed=1234$/);
  const expected = compareScenario(randomScenario(1234));
  await expectTable(page, expected);
  // Typing does not remount the field.
  await expect(seedField(page)).toBeFocused();
  const steps = (await page.getByTestId('ot-step-count').textContent()) ?? '';
  const otherwise = compareScenario(randomScenario(42));
  expect(expected.ot.messages.bytes).not.toBe(otherwise.ot.messages.bytes);

  await page.reload();
  await expect(seedField(page)).toHaveValue('1234');
  await expectTable(page, expected);
  await expect(page.getByTestId('ot-step-count')).toHaveText(steps);

  await seedField(page).fill('0');
  await expect(page.getByText('A whole number from 1 to 4294967295')).toBeVisible();
  await expect(seedField(page)).toHaveAttribute('aria-invalid', 'true');
  await expectTable(page, expected);
});

test('stepping reveals both columns up to the same virtual time', async ({ page }) => {
  const scenario = scenarios.find((s) => s.id === 'insert-delete-overlap')!;
  const expected = compareScenario(scenario);
  await page.goto(`/compare?scenario=${scenario.id}`);
  const slider = page.getByRole('slider', { name: 'Virtual time' });
  await slider.focus();
  await page.keyboard.press('Home');
  await expect(slider).toHaveAttribute('aria-valuetext', /^0 ms · 1 of \d+$/);
  // At 0 ms only A's delete has happened, in either engine.
  for (const name of [OT, CRDT]) {
    await expect(column(page, name).getByRole('listitem')).toHaveCount(1);
    await expect(column(page, name).getByRole('listitem')).toContainText('del(4,12)');
  }
  await expect(page.getByTestId('ot-result')).toContainText('At 0 ms');
  await expect(page.getByTestId('ot-result')).toContainText('Replicas differ');

  await page.getByRole('button', { name: 'Next moment' }).click();
  await expect(slider).toHaveAttribute('aria-valuetext', /^10 ms · 2 of/);
  for (const name of [OT, CRDT]) {
    await expect(column(page, name).getByRole('listitem')).toHaveCount(2);
  }

  await slider.focus();
  await page.keyboard.press('End');
  const end = Math.max(expected.ot.endTime, expected.crdt.endTime);
  await expect(slider).toHaveAttribute('aria-valuetext', new RegExp(`^${end} ms`));
  await expect(page.getByTestId('ot-result')).toContainText('Converged');
  await expect(page.getByTestId('ot-result')).toContainText(expected.ot.serverText);
});
