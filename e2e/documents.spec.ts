import { expect, test } from '@playwright/test';
import { createDocument, editorContent, saveStatus } from './helpers';

test('creates, renames and deletes documents', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('No documents yet.', { exact: false })).toBeVisible();

  const path = await createDocument(page);
  const title = page.getByRole('textbox', { name: 'Document title' });
  await expect(title).toHaveValue('Untitled');
  await title.fill('Trip notes');
  await title.press('Enter');

  await page.getByRole('link', { name: '← Documents' }).click();
  const list = page.getByRole('list', { name: 'Documents' });
  await expect(list.getByRole('link', { name: /Trip notes/ })).toHaveAttribute('href', path);

  await page.getByRole('button', { name: 'Rename Trip notes' }).click();
  const input = list.getByRole('textbox', { name: 'Document title' });
  await input.fill('  Packing   list ');
  await input.press('Enter');
  await expect(list.getByRole('link', { name: /Packing list/ })).toBeVisible();

  await page.reload();
  await expect(list.getByRole('link', { name: /Packing list/ })).toBeVisible();

  await page.getByRole('button', { name: 'Delete Packing list' }).click();
  await page.getByRole('button', { name: 'Confirm delete' }).click();
  await expect(page.getByText('No documents yet.', { exact: false })).toBeVisible();

  await page.goto(path);
  await expect(page.getByRole('heading', { name: 'Document not found' })).toBeVisible();
});

test('formats blocks and keeps content across reloads', async ({ page }) => {
  await createDocument(page);
  const content = editorContent(page);

  await content.click();
  await page.getByRole('button', { name: 'Heading 1' }).click();
  await page.keyboard.type('Agenda');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Bulleted list' }).click();
  await page.keyboard.type('First item');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Second item');
  await expect(saveStatus(page)).toHaveText('Saved');

  await page.reload();
  await expect(content.locator('h1')).toHaveText('Agenda');
  await expect(content.locator('ul > li')).toHaveText(['First item', 'Second item']);
});
