// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CableToggle } from './CableToggle';

afterEach(cleanup);

describe('CableToggle', () => {
  it('is a checked switch while online and asks to cut the cable on click', () => {
    const onChange = vi.fn();
    render(<CableToggle state="online" meta="38 ms" owner="Client A" onChange={onChange} />);

    const cable = screen.getByRole('switch', { name: 'Client A network cable: connected, 38 ms' });
    expect(cable.getAttribute('aria-checked')).toBe('true');
    expect(cable.textContent).toContain('Online');

    fireEvent.click(cable);
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it('is unchecked while offline and plugs the cable back in', () => {
    const onChange = vi.fn();
    render(<CableToggle state="offline" meta="1 queued" onChange={onChange} />);

    const cable = screen.getByRole('switch', { name: /cut/ });
    expect(cable.getAttribute('aria-checked')).toBe('false');
    expect(cable.dataset.state).toBe('offline');
    expect(cable.textContent).toContain('1 queued');

    fireEvent.click(cable);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('treats reconnecting as not connected', () => {
    const onChange = vi.fn();
    render(<CableToggle state="reconnecting" meta="retry 2.4 s" onChange={onChange} />);

    const cable = screen.getByRole('switch', { name: /reconnecting/ });
    expect(cable.getAttribute('aria-checked')).toBe('false');
    expect(cable.textContent).toContain('Reconnecting');
    fireEvent.click(cable);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('follows the plug when given, so a reconnecting cable can be cut', () => {
    const onChange = vi.fn();
    render(<CableToggle state="reconnecting" plugged meta="retry 1.2 s" onChange={onChange} />);

    const cable = screen.getByRole('switch', { name: /reconnecting/ });
    expect(cable.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(cable);
    expect(onChange).toHaveBeenCalledWith(false);
  });

  it('is keyboard operable as a native button', () => {
    render(<CableToggle state="online" onChange={() => undefined} />);
    const cable = screen.getByRole('switch');
    expect(cable.tagName).toBe('BUTTON');
    expect(cable.getAttribute('type')).toBe('button');
  });
});
