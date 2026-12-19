import { expect, test } from '@playwright/test';

test('loads the web app', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto('/');

  await expect(page).toHaveTitle('Mergeline');
  await expect(page.getByRole('link', { name: 'Mergeline home' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: 'Documents' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('serves an installable web app manifest', async ({ request }) => {
  const response = await request.get('/manifest.webmanifest');
  expect(response.ok()).toBe(true);
  const manifest = (await response.json()) as {
    name: string;
    display: string;
    start_url: string;
    icons: { sizes: string; type: string }[];
  };
  expect(manifest.name).toBe('Mergeline');
  expect(manifest.display).toBe('standalone');
  expect(manifest.start_url).toBe('/');
  const sizes = manifest.icons.filter((icon) => icon.type === 'image/png').map((i) => i.sizes);
  expect(sizes).toEqual(expect.arrayContaining(['192x192', '512x512']));
  for (const icon of ['/icons/icon-192.png', '/icons/icon-512.png']) {
    expect((await request.get(icon)).headers()['content-type']).toBe('image/png');
  }
});
