import { expect, test, type Page } from '@playwright/test';
import {
  compareScenario,
  concurrentInsert,
  insertDeleteOverlap,
  offlineBurst,
  randomScenario,
  scenarios,
  serverOutage,
  type Comparison,
  type RunResult,
} from '../packages/ot/src/index.js';

/** The table's raw numbers per row key and engine. */
const MEASURES: Record<string, (run: RunResult) => number | null> = {
  messages: (run) => run.messages.count,
  bytes: (run) => run.messages.bytes,
  'server-transforms': (run) => run.serverWork.transforms,
  'server-operations': (run) => run.serverWork.operations,
  'client-transforms': (run) => run.clientTransforms,
  connections: (run) => run.connections,
  dropped: (run) => run.dropped,
  'converged-at': (run) => run.convergedAt,
};

/** The picker's visible labels. */
const LABELS: Record<string, string> = {
  'concurrent-insert': 'Same spot',
  'insert-delete-overlap': 'Insert in delete',
  'offline-burst': 'Offline burst',
  'server-outage': 'Server outage',
  'flaky-network': 'Flaky network',
};

const OT = 'Operational transformation';
const CRDT = 'CRDT (Yjs, YATA)';
const ENGINES = [
  ['ot', OT],
  ['crdt', CRDT],
] as const;

const table = (page: Page) => page.getByRole('table', { name: 'Measured in this run' });
const picker = (page: Page) => page.getByRole('radiogroup', { name: 'Scenario' });
const option = (page: Page, label: string) => picker(page).getByRole('radio', { name: label });
const column = (page: Page, name: string) => page.getByRole('list', { name, exact: true });
const seedField = (page: Page) => page.getByRole('textbox', { name: 'Seed' });
const slider = (page: Page) => page.getByRole('slider', { name: 'Virtual time' });

const number = (value: number) => value.toLocaleString('en-US');
const ms = (value: number) => `${number(value)} ms`;

/** Every moment the slider stops at: the virtual times at which either engine recorded events. */
function momentsOf(expected: Comparison): number[] {
  const times = [...expected.ot.timeline, ...expected.crdt.timeline].map((e) => e.t);
  return [...new Set(times)].sort((a, b) => a - b);
}

/** What a cell shows for a measure: the number as written on the page, plus any note. */
function cellText(key: string, run: RunResult): string {
  const value = MEASURES[key]!(run);
  if (key === 'converged-at') return value === null ? 'Did not converge' : ms(value);
  const missed = run.messages.attempted - run.messages.count;
  const note =
    key === 'messages' && missed > 0 ? ` of ${number(run.messages.attempted)} tried` : '';
  return `${number(value ?? 0)}${note}`;
}

async function expectTable(page: Page, expected: Comparison) {
  for (const key of Object.keys(MEASURES)) {
    for (const engine of ['ot', 'crdt'] as const) {
      const cell = table(page).locator(`tr[data-row="${key}"] td[data-engine="${engine}"]`);
      await expect(cell, `${key} ${engine}`).toHaveText(cellText(key, expected[engine]));
      const value = MEASURES[key]!(expected[engine]);
      if (value === null) await expect(cell).not.toHaveAttribute('data-value');
      else await expect(cell).toHaveAttribute('data-value', String(value));
    }
  }
}

/** Moves the slider to moment `index` and waits until the page shows it. */
async function goToMoment(page: Page, moments: readonly number[], index: number) {
  await slider(page).fill(String(index));
  await expect(slider(page)).toHaveAttribute(
    'aria-valuetext',
    `${ms(moments[index]!)} · ${index + 1} of ${moments.length}`,
  );
}

const stepCount = (page: Page, name: string) => column(page, name).getByRole('listitem').count();

test('the navigation opens the comparison', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'OT vs CRDT' }).click();
  await expect(page).toHaveURL(/\/compare$/);
  await expect(page.getByRole('heading', { level: 1, name: 'OT vs CRDT' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'OT vs CRDT' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(picker(page).getByRole('radio')).toHaveCount(scenarios.length + 1);
  // The accessible name starts with the visible label, then says what the scenario runs.
  for (const scenario of scenarios) {
    const radio = option(page, LABELS[scenario.id]!);
    await expect(radio).toHaveText(LABELS[scenario.id]!);
    await expect(radio).toHaveAccessibleName(`${LABELS[scenario.id]}: ${scenario.title}`);
  }
  await expect(option(page, 'Same spot')).toHaveAttribute('aria-checked', 'true');
  for (const name of [OT, CRDT]) {
    await expect(page.getByRole('heading', { level: 2, name, exact: true })).toBeVisible();
  }
  await expect(table(page).getByRole('columnheader')).toHaveText(['Measure', 'OT', 'CRDT']);
  await expect(table(page).getByRole('rowheader').first()).toContainText('Messages');
  // The table scrolls sideways on narrow screens, so it is a tab stop.
  await expect(page.getByRole('region', { name: 'Measured in this run' })).toHaveAttribute(
    'tabindex',
    '0',
  );
});

test('every built-in scenario shows what the engines measure', async ({ page }) => {
  await page.goto('/compare');
  for (const scenario of scenarios) {
    await option(page, LABELS[scenario.id]!).click();
    await expect(page).toHaveURL(new RegExp(`scenario=${scenario.id}$`));
    const expected = compareScenario(scenario);
    await expectTable(page, expected);
    for (const [engine, name] of ENGINES) {
      const run = expected[engine];
      // One list item per step; at the end of the run every step is shown.
      const count = await stepCount(page, name);
      expect(count).toBeGreaterThan(0);
      await expect(page.getByTestId(`${engine}-step-count`)).toHaveText(`${count} steps`);
      await expect(page.getByTestId(`${engine}-result`)).toContainText(
        run.converged ? 'Converged' : 'Diverged',
      );
    }
    await expect(page.getByTestId('ot-result')).toContainText(expected.ot.serverText.trim());
  }
});

test('the base text is shown exactly, spaces and line breaks included', async ({ page }) => {
  for (const scenario of [offlineBurst, serverOutage, concurrentInsert]) {
    await page.goto(`/compare?scenario=${scenario.id}`);
    await expect(page.getByTestId('base-text')).toHaveText(JSON.stringify(scenario.initialText));
  }
  await page.goto(`/compare?scenario=${offlineBurst.id}`);
  await expect(page.getByTestId('base-text')).toHaveText('"Notes:\\n"');
  await page.goto(`/compare?scenario=${serverOutage.id}`);
  expect(await page.getByTestId('base-text').textContent()).toBe('"Agenda: "');
});

test('frames are listed under the step that sent them', async ({ page }) => {
  await page.goto(`/compare?scenario=${concurrentInsert.id}`);
  const steps = column(page, OT).getByRole('listitem').filter({ hasText: '600 ms' });
  // At 600 ms B applies A's revision 1, then the ack for its own revision 2 releases its buffer.
  const received = steps.filter({ hasText: "B applies A's op" });
  await expect(received).toHaveCount(1);
  await expect(received).not.toContainText('Frames:');
  const ack = steps.filter({ hasText: "B's op is confirmed" });
  await expect(ack).toContainText('ack r2');
  await expect(ack).toContainText('Frames: submit → server');
});

test('the picker is a radio group driven by the keyboard', async ({ page }) => {
  await page.goto('/compare');
  const first = option(page, 'Same spot');
  await first.focus();
  await page.keyboard.press('ArrowRight');
  const second = option(page, 'Insert in delete');
  await expect(second).toBeFocused();
  await expect(second).toHaveAttribute('aria-checked', 'true');
  await expectTable(page, compareScenario(scenarios[1]!));
  // One tab stop: only the checked option is in the tab order.
  await expect(first).toHaveAttribute('tabindex', '-1');
  await page.keyboard.press('End');
  const random = option(page, 'Random');
  await expect(random).toHaveAccessibleName('Random: scenario from a seed');
  await expect(random).toBeFocused();
  await expect(seedField(page)).toHaveValue('42');
  await expectTable(page, compareScenario(randomScenario(42)));
  await page.keyboard.press('Home');
  await expect(first).toBeFocused();
  await expect(first).toHaveAttribute('aria-checked', 'true');
  await expect(seedField(page)).toHaveCount(0);
});

test('a random seed reproduces the same run', async ({ page }) => {
  await page.goto('/compare?scenario=random&seed=42');
  // The summary counts scripted actions; the page adds the edits the runs applied.
  const intro = page.getByRole('heading', { level: 1 }).locator('xpath=following-sibling::p');
  await expect(intro).toContainText('3 clients, 40 scripted edit actions and outages.');
  await expect(intro).toContainText('They applied 50 edits in both engines');
  await seedField(page).fill('1234');
  await expect(page).toHaveURL(/scenario=random&seed=1234$/);
  const expected = compareScenario(randomScenario(1234));
  await expectTable(page, expected);
  // Typing does not remount the field.
  await expect(seedField(page)).toBeFocused();
  const steps = (await page.getByTestId('ot-step-count').textContent()) ?? '';
  const otherwise = compareScenario(randomScenario(42));
  expect(expected.ot.messages.bytes).not.toBe(otherwise.ot.messages.bytes);

  await page.reload();
  await expect(seedField(page)).toHaveValue('1234');
  await expectTable(page, expected);
  await expect(page.getByTestId('ot-step-count')).toHaveText(steps);
});

test('an invalid seed keeps the last valid one running and comes back as it', async ({ page }) => {
  await page.goto('/compare?scenario=random&seed=1234');
  const expected = compareScenario(randomScenario(1234));
  await seedField(page).fill('0');
  await expect(seedField(page)).toHaveAttribute('aria-invalid', 'true');
  await expect(
    page.getByText('A whole number from 1 to 4294967295. Seed 1234 is still shown.'),
  ).toBeVisible();
  await expectTable(page, expected);
  await expect(page).toHaveURL(/seed=1234$/);

  // Leaving Random and coming back shows the seed that runs, not the invalid text or 42.
  await option(page, 'Same spot').click();
  await expect(seedField(page)).toHaveCount(0);
  await option(page, 'Random').click();
  await expect(seedField(page)).toHaveValue('1234');
  await expect(seedField(page)).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page).toHaveURL(/scenario=random&seed=1234$/);
  await expectTable(page, expected);
});

test('stepping reveals both columns up to the same virtual time', async ({ page }) => {
  const expected = compareScenario(insertDeleteOverlap);
  const moments = momentsOf(expected);
  await page.goto(`/compare?scenario=${insertDeleteOverlap.id}`);
  await slider(page).focus();
  await page.keyboard.press('Home');
  const first = `0 ms · 1 of ${moments.length}`;
  await expect(slider(page)).toHaveAttribute('aria-valuetext', first);
  // The value next to the slider shows the same.
  await expect(page.getByRole('group', { name: 'Step through the run' })).toContainText(first);
  // At 0 ms only A's delete has happened, in either engine.
  for (const [engine, name] of ENGINES) {
    await expect(column(page, name).getByRole('listitem')).toHaveCount(1);
    await expect(column(page, name).getByRole('listitem')).toContainText('del(4,12)');
    await expect(page.getByTestId(`${engine}-step-count`)).toHaveText(/^1 of \d+ steps$/);
  }
  await expect(page.getByTestId('ot-result')).toContainText('At 0 ms');
  await expect(page.getByTestId('ot-result')).toContainText('Replicas differ');

  await page.getByRole('button', { name: 'Next moment' }).click();
  await expect(slider(page)).toHaveAttribute('aria-valuetext', /^10 ms · 2 of/);
  for (const [, name] of ENGINES) {
    await expect(column(page, name).getByRole('listitem')).toHaveCount(2);
  }

  await slider(page).focus();
  await page.keyboard.press('End');
  const end = moments.at(-1)!;
  expect(end).toBe(Math.max(expected.ot.endTime, expected.crdt.endTime));
  await expect(slider(page)).toHaveAttribute('aria-valuetext', new RegExp(`^${ms(end)}`));
  await expect(page.getByTestId('ot-result')).toContainText('Converged');
  await expect(page.getByTestId('ot-result')).toContainText(expected.ot.serverText);
});

test('a moment of one engine leaves the other column as it was', async ({ page }) => {
  const expected = compareScenario(serverOutage);
  const moments = momentsOf(expected);
  const times = {
    ot: new Set(expected.ot.timeline.map((e) => e.t)),
    crdt: new Set(expected.crdt.timeline.map((e) => e.t)),
  };
  await page.goto(`/compare?scenario=${serverOutage.id}`);
  for (const [engine, name] of ENGINES) {
    const [other, otherName] = ENGINES.find(([e]) => e !== engine)!;
    // A moment only this engine has, once the other column already lists steps.
    const otherStart = Math.min(...times[other]);
    const index = moments.findIndex(
      (t) => t > otherStart && times[engine].has(t) && !times[other].has(t),
    );
    expect(index, `a moment only ${engine} has`).toBeGreaterThan(0);
    const at = ms(moments[index]!);
    await goToMoment(page, moments, index - 1);
    const mine = await stepCount(page, name);
    const theirs = await stepCount(page, otherName);
    await goToMoment(page, moments, index);
    await expect.poll(() => stepCount(page, name)).toBeGreaterThan(mine);
    expect(await stepCount(page, otherName)).toBe(theirs);
    await expect(column(page, name).getByRole('listitem').last()).toContainText(at);
    await expect(column(page, otherName).getByRole('listitem').last()).not.toContainText(at);
    for (const [e] of ENGINES)
      await expect(page.getByTestId(`${e}-result`)).toContainText(`At ${at}`);
  }
});

test('the result boxes show every replica between the first and last step', async ({ page }) => {
  const expected = compareScenario(serverOutage);
  const moments = momentsOf(expected);
  const [otCheck] = expected.ot.checkpoints;
  const [crdtCheck] = expected.crdt.checkpoints;
  await page.goto(`/compare?scenario=${serverOutage.id}`);
  await goToMoment(page, moments, moments.indexOf(otCheck!.t));
  for (const [engine, checkpoint, server] of [
    ['ot', otCheck!, 'Server'],
    ['crdt', crdtCheck!, 'Relay'],
  ] as const) {
    const result = page.getByTestId(`${engine}-result`);
    await expect(result).toContainText(`At ${ms(checkpoint.t)}`);
    await expect(result).toContainText('Replicas differ');
    await expect(result.getByRole('term')).toHaveText([
      /Client A/,
      /Client B/,
      /Client C/,
      new RegExp(server),
    ]);
    // Exact texts, trailing spaces included: clients in order, then the server or relay.
    await expect
      .poll(() => result.getByRole('definition').allTextContents())
      .toEqual([checkpoint.texts.A, checkpoint.texts.B, checkpoint.texts.C, checkpoint.serverText]);
  }
  // During the outage OT shows three documents while the CRDT peers A and B already agree.
  expect(new Set(Object.values(otCheck!.texts)).size).toBe(3);
  expect(crdtCheck!.texts.A).toBe(crdtCheck!.texts.B);
});

test('Replay plays the moments in order, pauses and stops at the end', async ({ page }) => {
  const moments = momentsOf(compareScenario(insertDeleteOverlap));
  const last = moments.length - 1;
  const replay = page.getByRole('button', { name: 'Replay' });
  const pause = page.getByRole('button', { name: 'Pause' });
  await page.goto(`/compare?scenario=${insertDeleteOverlap.id}`);
  await expect(slider(page)).toHaveAttribute('aria-valuetext', new RegExp(` ${last + 1} of `));

  // From the end, Replay starts over at the first moment and then advances on its own.
  await replay.click();
  await expect(pause).toBeVisible();
  await expect(slider(page)).toHaveAttribute('aria-valuetext', /^0 ms · 1 of /);
  await expect(slider(page)).toHaveAttribute('aria-valuetext', / 2 of /);
  await expect(page.getByTestId('ot-step-count')).not.toHaveText(/^1 of /);

  // Pause holds the moment.
  await pause.click();
  await expect(replay).toBeVisible();
  const held = (await slider(page).getAttribute('aria-valuetext')) ?? '';
  await page.waitForTimeout(1_500);
  await expect(slider(page)).toHaveAttribute('aria-valuetext', held);

  // Played to the end, it stops there by itself.
  await goToMoment(page, moments, last - 1);
  await replay.click();
  await expect(pause).toBeVisible();
  await expect(slider(page)).toHaveAttribute(
    'aria-valuetext',
    `${ms(moments[last]!)} · ${last + 1} of ${moments.length}`,
  );
  await expect(replay).toBeVisible();
  await expect(page.getByTestId('ot-result')).toContainText('Converged');
});
