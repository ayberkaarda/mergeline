import { expect, type BrowserContext, type Page, type WebSocketRoute } from '@playwright/test';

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

/**
 * Lets a test hold back what the relay sends to the pages of a context, and deliver it later in
 * order. Edits made on two sides while both are held are truly concurrent, whatever the timing.
 * Call before the context opens a page.
 */
export async function relayGate(context: BrowserContext) {
  let held: [WebSocketRoute, string | Buffer][] | null = null;
  await context.routeWebSocket(/\/rooms\//, (page) => {
    const relay = page.connectToServer();
    relay.onMessage((message) => {
      if (held) held.push([page, message]);
      else page.send(message);
    });
  });
  return {
    hold() {
      held ??= [];
    },
    release() {
      const messages = held ?? [];
      held = null;
      for (const [page, message] of messages) page.send(message);
    },
  };
}
