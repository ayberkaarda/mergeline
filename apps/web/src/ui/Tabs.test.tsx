// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { TabPanel, Tabs } from './Tabs';

afterEach(cleanup);

const TABS = [
  { id: 'log', label: 'Op log', count: 43 },
  { id: 'items', label: 'Items', count: 7 },
  { id: 'clocks', label: 'Clocks' },
] as const;

type TabId = (typeof TABS)[number]['id'];

function Inspector() {
  const [selected, setSelected] = useState<TabId>('log');
  return (
    <>
      <Tabs label="Inspector" tabs={TABS} selected={selected} onSelect={setSelected} idPrefix="t" />
      {TABS.map((tab) => (
        <TabPanel key={tab.id} idPrefix="t" id={tab.id} selected={tab.id === selected}>
          {tab.label} panel
        </TabPanel>
      ))}
    </>
  );
}

const selectedTab = () =>
  screen.getAllByRole('tab').find((tab) => tab.getAttribute('aria-selected') === 'true');

describe('Tabs', () => {
  it('exposes a tab list with one selected tab and its panel', () => {
    render(<Inspector />);
    expect(screen.getByRole('tablist', { name: 'Inspector' })).toBeTruthy();
    expect(screen.getAllByRole('tab')).toHaveLength(3);
    expect(selectedTab()?.textContent).toBe('Op log43');
    const panel = screen.getByRole('tabpanel');
    expect(panel.textContent).toBe('Op log panel');
    expect(panel.getAttribute('aria-labelledby')).toBe(selectedTab()?.id);
  });

  it('keeps only the selected tab in the tab order', () => {
    render(<Inspector />);
    const [log, items, clocks] = screen.getAllByRole('tab');
    expect(log?.tabIndex).toBe(0);
    expect(items?.tabIndex).toBe(-1);
    expect(clocks?.tabIndex).toBe(-1);
  });

  it('selects on click', () => {
    render(<Inspector />);
    fireEvent.click(screen.getByRole('tab', { name: /Clocks/ }));
    expect(selectedTab()?.textContent).toBe('Clocks');
    expect(screen.getByRole('tabpanel').textContent).toBe('Clocks panel');
  });

  it('moves with arrow keys, Home and End, wrapping around', () => {
    render(<Inspector />);
    const first = screen.getByRole('tab', { name: /Op log/ });
    first.focus();

    fireEvent.keyDown(first, { key: 'ArrowRight' });
    expect(selectedTab()?.textContent).toBe('Items7');
    expect(document.activeElement).toBe(selectedTab());

    fireEvent.keyDown(document.activeElement as Element, { key: 'End' });
    expect(selectedTab()?.textContent).toBe('Clocks');

    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowRight' });
    expect(selectedTab()?.textContent).toBe('Op log43');

    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowLeft' });
    expect(selectedTab()?.textContent).toBe('Clocks');

    fireEvent.keyDown(document.activeElement as Element, { key: 'Home' });
    expect(selectedTab()?.textContent).toBe('Op log43');
  });
});
