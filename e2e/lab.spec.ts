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

/** Verdict, every client's connection and queue, and how many different texts are shown. */
async function labState(page: Page, letters: readonly string[]) {
  const perClient = await Promise.all(
    letters.map(async (letter) => ({
      cable: await cable(page, letter).getAttribute('data-state'),
      queue: await pane(page, letter).locator('.lab-pane__queue').textContent(),
      text: await documentText(page, letter),
    })),
  );
  return {
    verdict: await badge(page).getAttribute('data-state'),
    cables: perClient.map((client) => client.cable),
    queues: perClient.map((client) => client.queue),
    distinctTexts: new Set(perClient.map((client) => client.text)).size,
  };
}

/**
 * Converged in one observation: the badge says so, every client is online with nothing queued,
 * and all editors show the same text.
 */
async function expectConverged(page: Page, letters: readonly string[], timeout = 20_000) {
  await expect
    .poll(() => labState(page, letters), { timeout })
    .toEqual({
      verdict: 'converged',
      cables: letters.map(() => 'online'),
      queues: letters.map(() => 'synced'),
      distinctTexts: 1,
    });
  await expect(badge(page)).toContainText('Converged');
}

/** Plugs a client's cable in or cuts it, and waits until the switch shows it. */
async function setCable(page: Page, letter: string, plugged: boolean) {
  const control = cable(page, letter);
  if ((await control.getAttribute('aria-checked')) !== String(plugged)) await control.click();
  await expect(control).toHaveAttribute('aria-checked', String(plugged));
  if (!plugged) await expect(control).toHaveAttribute('data-state', 'offline');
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
  await expect(slider).toHaveValue(String(value));
}

async function openLab(page: Page) {
  await page.goto('/lab');
  await expect(page.getByRole('heading', { name: 'Lab' })).toBeVisible();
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

  await setCable(page, 'A', false);
  await expect(pane(page, 'A')).toContainText('Offline');

  await typeAt(page, 'A', 'end', ' Written offline by A.');
  await typeAt(page, 'B', 'end', ' Written online by B.');
  await expect(badge(page)).toHaveAttribute('data-state', 'diverged', { timeout: 10_000 });
  await expect(editor(page, 'B')).not.toContainText('Written offline by A.');
  await expect(pane(page, 'A')).toContainText('queued');

  await setCable(page, 'A', true);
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
  // Both settings reached the link, not just the slider: the cable reports the latency.
  for (const letter of ['A', 'B']) {
    await expect(pane(page, letter).getByRole('slider', { name: 'Latency' })).toHaveValue('300');
    await expect(cable(page, letter)).toContainText('300 ms');
  }

  await setCable(page, 'B', false);
  await typeAt(page, 'A', 'start', 'Slow and lossy. ');
  await typeAt(page, 'B', 'end', ' Cut off, then back.');
  await setCable(page, 'B', true);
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
    await expect(pane(page, 'C')).toBeVisible();
    await expectConverged(page, letters);
    const plugged: Record<string, boolean> = { A: true, B: true, C: true };

    for (let step = 0; step < 14; step++) {
      const letter = letters[Math.floor(random() * letters.length)] ?? 'A';
      const roll = random();
      if (roll < 0.3) {
        plugged[letter] = !plugged[letter];
        await setCable(page, letter, plugged[letter]);
      } else {
        const word = ['merge', 'relay', 'origin', 'clock', 'replica'][Math.floor(random() * 5)];
        await typeAt(page, letter, roll < 0.65 ? 'end' : 'start', ` ${word}${step}`);
      }
    }
    // Heal every cable that is still cut.
    for (const letter of letters) await setCable(page, letter, true);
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
