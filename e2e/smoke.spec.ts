import { expect, test } from '@playwright/test';

test('loads the web app', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto('/');

  await expect(page).toHaveTitle('Mergeline');
  await expect(page.getByRole('heading', { level: 1, name: 'Mergeline' })).toBeVisible();
  expect(errors).toEqual([]);
});
