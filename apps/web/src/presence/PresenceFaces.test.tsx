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

  it('edits the name and colour and closes on Escape', () => {
    const onChange = vi.fn();
    render(<PresenceFaces peers={[]} self={SELF} onChange={onChange} />);
    expect(screen.getByRole('group', { name: 'Only you in this document' })).toBeTruthy();
    const you = screen.getByRole('button', { name: /^You: Ada/ });
    fireEvent.click(you);
    expect(you.getAttribute('aria-expanded')).toBe('true');

    fireEvent.change(screen.getByRole('textbox', { name: 'Your name' }), {
      target: { value: 'Ada L' },
    });
    expect(onChange).toHaveBeenCalledWith({ name: 'Ada L' });
    fireEvent.click(screen.getByRole('radio', { name: 'Rose' }));
    expect(onChange).toHaveBeenCalledWith({ slot: 'b' });

    fireEvent.keyDown(screen.getByRole('dialog', { name: 'How others see you' }), {
      key: 'Escape',
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(you);
  });
});
