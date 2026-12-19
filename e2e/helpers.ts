import { existsSync } from 'node:fs';
import {
  expect,
  type BrowserContext,
  type Page,
  test,
  type WebSocketRoute,
} from '@playwright/test';

/**
 * Whether this checkout has the WebAssembly CRDT built; the app build includes it only then.
 * A checkout without the Rust toolchain has none, and the app runs on Yjs alone.
 */
export const wasmBuilt = existsSync(
  new URL('../packages/crdt-wasm/dist/wasm/mergeline_crdt_bg.wasm', import.meta.url),
);

/**
 * For a test that needs the WebAssembly CRDT: skipped in a checkout without it, unless
 * `MERGELINE_REQUIRE_WASM=1` (CI) demands the build, which then fails the test when missing.
 */
export function requireWasm(): void {
  if (process.env.MERGELINE_REQUIRE_WASM === '1') {
    expect(wasmBuilt, 'MERGELINE_REQUIRE_WASM=1 but the WebAssembly CRDT is not built').toBe(true);
    return;
  }
  test.skip(
    !wasmBuilt,
    'needs the WebAssembly CRDT: pnpm --filter @mergeline/crdt-wasm build:wasm',
  );
}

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

/**
 * The share link of the open document as a path with its key (`/d/<id>#k=…`), read from the
 * Share dialog: what a collaborator needs to open an end-to-end encrypted document.
 */
export async function shareLink(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const text = await dialog.locator('.share-dialog__url').textContent();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toBeHidden();
  const url = new URL(text ?? '');
  expect(url.hash).toMatch(/^#k=[A-Za-z0-9_-]{43}$/);
  return `${url.pathname}${url.hash}`;
}

/** Creates a document and returns its share link (path and key). */
export async function createSharedDocument(page: Page): Promise<string> {
  await createDocument(page);
  return shareLink(page);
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
