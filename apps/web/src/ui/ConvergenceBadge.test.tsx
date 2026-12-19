// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ConvergenceBadge, shortHash } from './ConvergenceBadge';

afterEach(cleanup);

describe('shortHash', () => {
  it('keeps eight hex digits in two groups', () => {
    expect(shortHash('7C2E91AFdeadbeef')).toBe('7c2e 91af');
    expect(shortHash('3b10')).toBe('3b10');
  });
});

describe('ConvergenceBadge', () => {
  it('names the verdict and shows one hash when converged', () => {
    render(<ConvergenceBadge state="converged" hash="7c2e91af00" />);
    const badge = screen.getByRole('status');
    expect(badge.dataset.state).toBe('converged');
    expect(badge.textContent).toBe('Converged7c2e 91af');
  });

  it('counts updates in flight while syncing', () => {
    render(<ConvergenceBadge state="syncing" inFlight={1} />);
    expect(screen.getByRole('status').textContent).toContain('Syncing1 update in flight');
  });

  it('shows a hash per replica joined by ≠ when diverged', () => {
    render(
      <ConvergenceBadge
        state="diverged"
        hashes={[
          { client: 'A', hash: '3b10c4e2' },
          { client: 'B', hash: '7c2e91af' },
        ]}
      />,
    );
    const badge = screen.getByRole('status');
    expect(badge.dataset.state).toBe('diverged');
    expect(badge.textContent).toBe('DivergedA 3b10 c4e2≠ B 7c2e 91af');
  });
});
