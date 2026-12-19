// @vitest-environment jsdom
import type { PresencePeer } from '@mergeline/editor';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initialOf, PresenceFaces, splitFaces } from './PresenceFaces';

afterEach(cleanup);

const peer = (clientId: number, name: string): PresencePeer => ({
  clientId,
  name,
  slot: 'b',
  editing: false,
});

const SELF = { name: 'Ada', slot: 'c' } as const;

describe('splitFaces', () => {
  it('shows everyone while they fit', () => {
    expect(splitFaces([1, 2, 3], 3)).toEqual({ visible: [1, 2, 3], hidden: [] });
  });

  it('gives the last place to the overflow counter', () => {
    expect(splitFaces([1, 2, 3, 4, 5], 3)).toEqual({ visible: [1, 2], hidden: [3, 4, 5] });
  });
});

describe('initialOf', () => {
  it('takes a whole first character', () => {
    expect(initialOf('mira')).toBe('M');
    expect(initialOf('😀 smile')).toBe('😀');
    expect(initialOf('   ')).toBe('?');
  });
});

describe('PresenceFaces', () => {
  it('names every face and marks this browser as "you"', () => {
    render(
      <PresenceFaces peers={[peer(1, 'Tomas'), peer(2, 'Mira')]} self={SELF} onChange={vi.fn()} />,
    );
    const group = screen.getByRole('group', { name: '2 other people in this document' });
    expect(group).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Tomas' }).getAttribute('title')).toBe('Tomas');
    expect(screen.getByRole('img', { name: 'Mira' })).toBeTruthy();
    const you = screen.getByRole('button', { name: 'You: Ada. Change your name or colour' });
    expect(you.getAttribute('title')).toBe('Ada (you)');
  });

  it('collapses the overflow into +N with the hidden names', () => {
    const peers = ['A1', 'B2', 'C3', 'D4', 'E5'].map((name, index) => peer(index + 1, name));
    render(<PresenceFaces peers={peers} self={SELF} onChange={vi.fn()} max={4} />);
    // Four places: two faces, the counter, and "you".
    expect(screen.getByRole('img', { name: 'A1' })).toBeTruthy();
    expect(screen.queryByRole('img', { name: 'C3' })).toBeNull();
    const more = screen.getByRole('img', { name: '3 more: C3, D4, E5' });
    expect(more.textContent).toBe('+3');
  });

  it('commits a name on Enter, never while typing, and changes the colour at once', () => {
    const onChange = vi.fn();
    render(<PresenceFaces peers={[]} self={SELF} onChange={onChange} />);
    expect(screen.getByRole('group', { name: 'Only you in this document' })).toBeTruthy();
    const you = screen.getByRole('button', { name: /^You: Ada/ });
    fireEvent.click(you);
    expect(you.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText(/every document you open in this browser/)).toBeTruthy();

    const field = screen.getByRole('textbox', { name: 'Your name' });
    fireEvent.change(field, { target: { value: 'Ada' } });
    fireEvent.change(field, { target: { value: 'Ada L' } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({ name: 'Ada L' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(you);

    fireEvent.click(you);
    fireEvent.click(screen.getByRole('radio', { name: 'Rose' }));
    expect(onChange).toHaveBeenLastCalledWith({ slot: 'b' });
  });

  it('discards a typed name on Escape', () => {
    const onChange = vi.fn();
    render(<PresenceFaces peers={[]} self={SELF} onChange={onChange} />);
    const you = screen.getByRole('button', { name: /^You: Ada/ });
    fireEvent.click(you);
    fireEvent.change(screen.getByRole('textbox', { name: 'Your name' }), {
      target: { value: 'Half a na' },
    });
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'How others see you' }), {
      key: 'Escape',
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(you);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('commits a name when the field is left or the form is closed from outside', () => {
    const onChange = vi.fn();
    render(<PresenceFaces peers={[]} self={SELF} onChange={onChange} />);
    const you = screen.getByRole('button', { name: /^You: Ada/ });
    fireEvent.click(you);
    const field = screen.getByRole('textbox', { name: 'Your name' });
    fireEvent.change(field, { target: { value: 'Ada B' } });
    fireEvent.blur(field);
    expect(onChange).toHaveBeenLastCalledWith({ name: 'Ada B' });

    fireEvent.change(field, { target: { value: 'Ada C' } });
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onChange).toHaveBeenLastCalledWith({ name: 'Ada C' });
    // A blank name is never sent.
    onChange.mockClear();
    fireEvent.click(you);
    fireEvent.change(screen.getByRole('textbox', { name: 'Your name' }), {
      target: { value: '\u3164 ' },
    });
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Your name' }), { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('follows a rename from another tab until the user types', () => {
    const onChange = vi.fn();
    const { rerender } = render(<PresenceFaces peers={[]} self={SELF} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: /^You: Ada/ }));
    const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Your name' });
    rerender(<PresenceFaces peers={[]} self={{ ...SELF, name: 'Ann' }} onChange={onChange} />);
    expect(field.value).toBe('Ann');
    // Picking a colour leaves the field: nothing was typed, so no name is sent back.
    fireEvent.blur(field);
    fireEvent.click(screen.getByRole('radio', { name: 'Cyan' }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({ slot: 'd' });
  });

  it('lists everyone by full name from the faces, for keyboard and touch', () => {
    const peers = ['Tomas Lindqvist', 'Mira', 'C3', 'D4', 'E5'].map((name, index) =>
      peer(index + 1, name),
    );
    render(<PresenceFaces peers={peers} self={SELF} onChange={vi.fn()} max={4} />);
    const people = screen.getByRole('button', { name: /^Show who is in this document/ });
    expect(people.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(people);
    expect(people.getAttribute('aria-expanded')).toBe('true');
    const list = screen.getByRole('region', { name: 'People in this document' });
    expect(people.getAttribute('aria-controls')).toBe(list.id);
    const rows = [...list.querySelectorAll('li')].map((row) => row.textContent);
    expect(rows).toEqual(['TTomas Lindqvist', 'MMira', 'CC3', 'DD4', 'EE5', 'AAdayou']);

    fireEvent.keyDown(people, { key: 'Escape' });
    expect(screen.queryByRole('region')).toBeNull();
    expect(document.activeElement).toBe(people);
  });

  it('keeps an emoji initial whole on a face', () => {
    render(<PresenceFaces peers={[peer(1, '😀 smile')]} self={SELF} onChange={vi.fn()} />);
    expect(screen.getByRole('img', { name: '😀 smile' }).textContent).toBe('😀');
  });
});
