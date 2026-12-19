// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { Segmented } from './Segmented';

afterEach(cleanup);

const OPTIONS = [
  { value: 'a', label: 'A', name: 'Client A' },
  { value: 'b', label: 'B', name: 'Client B' },
  { value: 'relay', label: 'Relay' },
] as const;

type Party = (typeof OPTIONS)[number]['value'];

function Follow({ mode }: { mode: 'buttons' | 'radio' }) {
  const [value, setValue] = useState<Party>('a');
  return (
    <Segmented label="Follow" options={OPTIONS} value={value} onChange={setValue} mode={mode} />
  );
}

describe('Segmented', () => {
  it('is a group of pressed buttons by default', () => {
    render(<Follow mode="buttons" />);
    expect(screen.getByRole('group', { name: 'Follow' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Client A' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
  });

  it('as a radio group has one tab stop and moves the choice with arrow keys', () => {
    render(<Follow mode="radio" />);
    expect(screen.getByRole('radiogroup', { name: 'Follow' })).toBeTruthy();
    const radios = screen.getAllByRole('radio');
    expect(radios.map((radio) => radio.getAttribute('tabindex'))).toEqual(['0', '-1', '-1']);
    const first = screen.getByRole('radio', { name: 'Client A' });
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    const second = screen.getByRole('radio', { name: 'Client B' });
    expect(second.getAttribute('aria-checked')).toBe('true');
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second, { key: 'End' });
    expect(screen.getByRole('radio', { name: 'Relay' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowRight' });
    expect(first.getAttribute('aria-checked')).toBe('true');
  });
});
