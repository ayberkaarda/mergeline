import { expect, test, type Locator, type Page } from '@playwright/test';

const pane = (page: Page, letter: string) => page.getByRole('region', { name: `Client ${letter}` });
const editor = (page: Page, letter: string) =>
  pane(page, letter).getByRole('textbox', { name: `Client ${letter} document` });
const cable = (page: Page, letter: string) => pane(page, letter).getByRole('switch');
const badge = (page: Page) => page.locator('.ml-converge');

// Simulated latency, loss and reconnect backoff make these runs longer than the default budget.
test.describe.configure({ timeout: 90_000 });

/** Document text of a client's editor, without other clients' caret flags. */
const documentText = (page: Page, letter: string) =>
  editor(page, letter).evaluate((element) => {
    const copy = element.cloneNode(true) as HTMLElement;
    for (const caret of copy.querySelectorAll('.ml-caret')) caret.remove();
    return copy.textContent;
  });

/** Converged, with every client's editor showing the same text. */
async function expectConverged(page: Page, letters: readonly string[], timeout = 20_000) {
  await expect(badge(page)).toHaveAttribute('data-state', 'converged', { timeout });
  await expect(badge(page)).toContainText('Converged');
  await expect
    .poll(
      async () =>
        new Set(await Promise.all(letters.map((letter) => documentText(page, letter)))).size,
      { timeout },
    )
    .toBe(1);
}

async function typeAt(page: Page, letter: string, where: 'start' | 'end', text: string) {
  await editor(page, letter).click();
  await page.keyboard.press(where === 'end' ? 'Control+End' : 'Control+Home');
  await page.keyboard.type(text);
}

/** Sets a range input the way a drag would, firing React's change handler. */
async function setRange(slider: Locator, value: number) {
  await slider.evaluate((element, next) => {
    const input = element as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, String(next));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
}

async function openLab(page: Page) {
  await page.goto('/lab');
  await expect(page.getByRole('heading', { name: 'Lab' })).toBeVisible();
  for (const letter of ['A', 'B']) {
    await expect(cable(page, letter)).toHaveAttribute('aria-checked', 'true', { timeout: 15_000 });
  }
  await expectConverged(page, ['A', 'B']);
}

/** mulberry32: the same seed replays the same run. */
function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

test('cutting a client, editing both and reconnecting ends converged', async ({ page }) => {
  await openLab(page);
  await expect(page.getByRole('link', { name: 'Lab' })).toHaveAttribute('aria-current', 'page');

  await cable(page, 'A').click();
  await expect(cable(page, 'A')).toHaveAttribute('aria-checked', 'false');
  await expect(pane(page, 'A')).toContainText('Offline');

  await typeAt(page, 'A', 'end', ' Written offline by A.');
  await typeAt(page, 'B', 'end', ' Written online by B.');
  await expect(badge(page)).toHaveAttribute('data-state', 'diverged', { timeout: 10_000 });
  await expect(editor(page, 'B')).not.toContainText('Written offline by A.');
  await expect(pane(page, 'A')).toContainText('queued');

  await cable(page, 'A').click();
  await expectConverged(page, ['A', 'B']);
  for (const letter of ['A', 'B']) {
    await expect(editor(page, letter)).toContainText('Written offline by A.');
    await expect(editor(page, letter)).toContainText('Written online by B.');
  }
});

test('converges with latency and packet drop on both links', async ({ page }) => {
  await openLab(page);
  for (const letter of ['A', 'B']) {
    await setRange(pane(page, letter).getByRole('slider', { name: 'Latency' }), 300);
    await setRange(pane(page, letter).getByRole('slider', { name: 'Drop' }), 25);
  }
  await expect(pane(page, 'A').getByRole('slider', { name: 'Drop' })).toHaveValue('25');

  await cable(page, 'B').click();
  await typeAt(page, 'A', 'start', 'Slow and lossy. ');
  await typeAt(page, 'B', 'end', ' Cut off, then back.');
  await cable(page, 'B').click();
  await typeAt(page, 'A', 'end', ' Still typing.');
  await expectConverged(page, ['A', 'B'], 40_000);
  for (const letter of ['A', 'B']) {
    await expect(editor(page, letter)).toContainText('Slow and lossy.');
    await expect(editor(page, letter)).toContainText('Cut off, then back.');
    await expect(editor(page, letter)).toContainText('Still typing.');
  }
});

for (const seed of [11, 23, 37]) {
  test(`random cuts, heals and edits end converged (seed ${seed})`, async ({ page }) => {
    const random = prng(seed);
    await openLab(page);
    await page.getByRole('button', { name: '3', exact: true }).click();
    const letters = ['A', 'B', 'C'];
    await expectConverged(page, letters);

    for (let step = 0; step < 14; step++) {
      const letter = letters[Math.floor(random() * letters.length)] ?? 'A';
      const roll = random();
      if (roll < 0.3) {
        await cable(page, letter).click();
      } else {
        const word = ['merge', 'relay', 'origin', 'clock', 'replica'][Math.floor(random() * 5)];
        await typeAt(page, letter, roll < 0.65 ? 'end' : 'start', ` ${word}${step}`);
      }
    }
    // Heal every cable that is still cut.
    for (const letter of letters) {
      if ((await cable(page, letter).getAttribute('data-state')) === 'offline') {
        await cable(page, letter).click();
      }
    }
    await expectConverged(page, letters, 30_000);
  });
}

test('four clients converge after the flaky-network scenario', async ({ page }) => {
  await openLab(page);
  await page.getByRole('combobox').selectOption('standup');
  await expect(pane(page, 'D')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Playing scenario' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play scenario' })).toBeEnabled({
    timeout: 30_000,
  });
  await expectConverged(page, ['A', 'B', 'C', 'D'], 30_000);
  await expect(editor(page, 'A')).toContainText('Fuzz: 10 000 seeds, all converged');
});
