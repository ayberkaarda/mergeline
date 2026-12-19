import { expect, test } from '@playwright/test';
import { wasmBuilt } from './helpers';

// A checkout without the Rust toolchain builds the app without the WebAssembly CRDT. Runs only
// in such a checkout; CI builds the module, and a jsdom test covers the benchmark page's side.
test.skip(wasmBuilt, 'this checkout includes the WebAssembly CRDT');

test('the lab and the benchmark say the Mergeline CRDT is not included', async ({ page }) => {
  await page.goto('/lab?engine=mergeline');
  await expect(page.getByRole('alert')).toContainText(
    'This build of the app does not include the Mergeline CRDT',
  );
  await page
    .getByRole('group', { name: 'Engine' })
    .getByRole('button', { name: 'Yjs engine' })
    .click();
  await expect(page.locator('.ml-converge')).toHaveAttribute('data-state', 'converged', {
    timeout: 20_000,
  });

  await page.goto('/benchmark');
  await expect(page.getByText(/^Published run · /)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Run in this browser' })).toBeDisabled();
  await expect(page.getByRole('note')).toContainText('does not include the Mergeline CRDT');
});
