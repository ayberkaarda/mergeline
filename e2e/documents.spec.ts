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

  await page.getByRole('link', { name: 'Back to documents' }).click();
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
  await expect(page.getByRole('heading', { name: 'Not on this device yet' })).toBeVisible();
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

test('opens a document id this device does not know yet', async ({ page }) => {
  await page.goto('/d/shared-from-a-friend');
  await expect(page.getByRole('heading', { name: 'Not on this device yet' })).toBeVisible();
  await page.getByRole('button', { name: 'Open document' }).click();
  await expect(editorContent(page)).toBeVisible();
  await editorContent(page).click();
  await page.keyboard.type('Joined');
  await expect(saveStatus(page)).toHaveText('Saved');

  await page.getByRole('link', { name: 'Back to documents' }).click();
  await expect(page.getByRole('link', { name: /Untitled/ })).toHaveAttribute(
    'href',
    '/d/shared-from-a-friend',
  );
});

test('stores a typed title without leaving the field', async ({ page }) => {
  await createDocument(page);
  const title = page.getByRole('textbox', { name: 'Document title' });
  await title.fill('Draft title');
  await expect(saveStatus(page)).toHaveText('Saving…');
  await expect(saveStatus(page)).toHaveText('Saved');
  await page.reload();
  await expect(title).toHaveValue('Draft title');
});

test('stops editing when the document is deleted in another tab', async ({ page, context }) => {
  const path = await createDocument(page);
  await page.getByRole('textbox', { name: 'Document title' }).fill('Shared tab');
  await expect(saveStatus(page)).toHaveText('Saved');

  const other = await context.newPage();
  await other.goto('/');
  await other.getByRole('button', { name: 'Delete Shared tab' }).click();
  await other.getByRole('button', { name: 'Confirm delete' }).click();
  await expect(other.getByText('No documents yet.', { exact: false })).toBeVisible();

  await expect(page.getByRole('heading', { name: 'Document deleted' })).toBeVisible();
  await expect(editorContent(page)).toHaveCount(0);
  expect(new URL(page.url()).pathname).toBe(path);
});

test('opens another document after the open one is deleted', async ({ page }) => {
  await createDocument(page);
  await page.getByRole('textbox', { name: 'Document title' }).fill('Kept');
  await expect(saveStatus(page)).toHaveText('Saved');
  await createDocument(page);
  await page.getByRole('textbox', { name: 'Document title' }).fill('Doomed');
  await expect(saveStatus(page)).toHaveText('Saved');

  // Delete the open document from the side list, then pick the other one there.
  await page.getByRole('button', { name: 'Delete Doomed' }).click();
  await page.getByRole('button', { name: 'Confirm delete' }).click();
  await expect(page.getByRole('heading', { name: 'Document deleted' })).toBeVisible();
  await page.getByRole('list', { name: 'Documents' }).getByRole('link', { name: /Kept/ }).click();

  await expect(page.getByRole('textbox', { name: 'Document title' })).toHaveValue('Kept');
  await expect(page.getByRole('heading', { name: 'Document deleted' })).toHaveCount(0);
  await expect(editorContent(page)).toBeVisible();
});
