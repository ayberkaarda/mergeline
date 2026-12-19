import { expect, type Page } from '@playwright/test';

/** Editable area of the document editor. */
export const editorContent = (page: Page) =>
  page.getByRole('textbox', { name: 'Document content' });

export const saveStatus = (page: Page) => page.locator('.save-indicator');

/** Creates a document from the list page and waits for the editor to be ready. */
export async function createDocument(page: Page): Promise<string> {
  await page.goto('/');
  await page.getByRole('button', { name: 'New document' }).click();
  await expect(page).toHaveURL(/\/d\/[A-Za-z0-9-]+$/);
  await expect(editorContent(page)).toBeVisible();
  await expect(saveStatus(page)).toHaveText('Saved');
  return new URL(page.url()).pathname;
}

/** Waits until a service worker controls the page. */
export async function waitForServiceWorker(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
}
