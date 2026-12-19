import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { requireWasm } from './helpers';

interface Engine {
  readonly localMs: number[];
  readonly stateBytes: number;
}
interface Published {
  readonly date: string;
  readonly traces: { name: string; ops: number; mergeline: Engine; yjs: Engine }[];
}

const published = JSON.parse(
  readFileSync(new URL('../packages/crdt-wasm/bench/results.json', import.meta.url), 'utf8'),
) as Published;

const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
const opsPerSecond = (ops: number, times: number[]) => Math.round(ops / (median(times) / 1000));

test.describe.configure({ timeout: 120_000 });

test('shows the published numbers of every trace', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'Benchmark' }).click();
  await expect(page).toHaveURL(/\/benchmark$/);
  await expect(page.getByRole('heading', { name: 'Benchmark', level: 1 })).toBeVisible();
  await expect(page.getByText(`Published run · ${published.date}`)).toBeVisible();
  await expect(page.getByText('Sample data')).toHaveCount(0);

  // Every trace's numbers come from the published file, formatted as the table shows them.
  for (const trace of published.traces) {
    await page.getByRole('radio', { name: new RegExp(`^${trace.name}`) }).click();
    const table = page.getByRole('region', { name: /^All measurements/ });
    const local = table.getByRole('row', { name: /Local edits/ });
    await expect(local).toContainText(
      opsPerSecond(trace.ops, trace.mergeline.localMs).toLocaleString('en-US'),
    );
    await expect(local).toContainText(
      opsPerSecond(trace.ops, trace.yjs.localMs).toLocaleString('en-US'),
    );
    const runs = page.getByRole('region', { name: /^Runs/ }).first();
    await expect(runs.getByRole('row')).toHaveCount(trace.mergeline.localMs.length + 1);
  }
  // The chart has a table of its data.
  await page.getByText('Chart data as a table').first().click();
  await expect(page.getByRole('table', { name: /Cumulative replay time/ }).first()).toBeVisible();
  // Memory is measured differently per engine: each figure names its method, with no verdict.
  const memory = page.getByRole('region', { name: 'Memory after replay' });
  await expect(memory).toContainText('Measured differently');
  await expect(memory).not.toContainText(/more memory|less memory/);
});

test('completes a run in this browser', async ({ page }) => {
  requireWasm();
  await page.goto('/benchmark');
  const live = page.locator('[data-live-state]');
  await expect(live).toHaveAttribute('data-live-state', 'idle');
  await page.getByRole('button', { name: 'Run in this browser' }).click();
  await expect(live).toHaveAttribute('data-live-state', 'done', { timeout: 90_000 });
  await expect(live.getByText(/^Your run · /)).toBeVisible();
  await expect(live.getByRole('region', { name: /^Runs/ }).getByRole('row')).toHaveCount(6);
  await expect(live.getByRole('region', { name: 'Replay throughput' })).toContainText('ops/s');
});
