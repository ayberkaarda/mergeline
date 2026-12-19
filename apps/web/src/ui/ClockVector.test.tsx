// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ClockVector, clockEntries } from './ClockVector';

afterEach(cleanup);

describe('clockEntries', () => {
  it('marks clocks behind the reference with their deficit', () => {
    expect(clockEntries({ b: 9, a: 27 }, { a: 34, b: 9 })).toEqual([
      { slot: 'a', clock: 27, behind: 7 },
      { slot: 'b', clock: 9 },
    ]);
  });

  it('has no deficits without a reference', () => {
    expect(clockEntries({ a: 3 })).toEqual([{ slot: 'a', clock: 3 }]);
  });
});

describe('ClockVector', () => {
  it('renders one cell per client with the deficit for cells behind', () => {
    render(
      <ClockVector
        entries={[
          { slot: 'a', clock: 27, behind: 7 },
          { slot: 'b', clock: 9 },
        ]}
      />,
    );
    const vector = screen.getByRole('img', { name: 'State vector: A 27, 7 behind; B 9' });
    const cells = vector.querySelectorAll('.ml-clock__cell');
    expect(cells).toHaveLength(2);
    expect(cells[0]?.classList.contains('ml-clock__cell--behind')).toBe(true);
    expect(cells[0]?.textContent).toBe('A27−7');
    expect(cells[1]?.classList.contains('ml-clock__cell--behind')).toBe(false);
    expect(cells[1]?.textContent).toBe('B9');
  });
});
