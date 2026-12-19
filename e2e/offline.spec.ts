import { expect, test } from '@playwright/test';
import { createDocument, editorContent, saveStatus, waitForServiceWorker } from './helpers';

test('reloads offline from the service worker with the document intact', async ({
  page,
  context,
}) => {
  await page.goto('/');
  await waitForServiceWorker(page);

  const path = await createDocument(page);
  await page.getByRole('textbox', { name: 'Document title' }).fill('Offline draft');
  await page.getByRole('textbox', { name: 'Document title' }).press('Enter');

  const content = editorContent(page);
  await content.click();
  await page.getByRole('button', { name: 'Heading 2' }).click();
  await page.keyboard.type('Written online');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Kept while offline.');
  await expect(saveStatus(page)).toHaveText('Saved');

  await context.setOffline(true);
  expect(await page.evaluate(() => navigator.onLine)).toBe(false);

  const response = await page.reload();
  expect(response?.fromServiceWorker()).toBe(true);
  await expect(content.locator('h2')).toHaveText('Written online');
  await expect(content.locator('p')).toHaveText('Kept while offline.');
  await expect(page.getByRole('textbox', { name: 'Document title' })).toHaveValue('Offline draft');

  // Edits made while offline are persisted too.
  await content.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type(' Still here.');
  await expect(saveStatus(page)).toHaveText('Saved');

  // Navigating to the list and opening a deep link both work without a network.
  await page.getByRole('link', { name: 'Back to documents' }).click();
  await expect(page.getByRole('link', { name: /Offline draft/ })).toBeVisible();
  const deepLink = await page.goto(path);
  expect(deepLink?.fromServiceWorker()).toBe(true);
  await expect(content.locator('p')).toHaveText('Kept while offline. Still here.');

  await context.setOffline(false);
});
