// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BenchmarkPage } from './BenchmarkPage';

// A build made without the Rust toolchain: no WebAssembly CRDT.
vi.mock('../lab/crdt/wasm', () => ({
  crdtIncluded: false,
  loadCrdt: () => Promise.resolve(false),
}));

// jsdom has no layout; the chart only needs the observer to exist.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

afterEach(cleanup);

describe('BenchmarkPage', () => {
  it('shows the published run and explains why a build without the CRDT cannot run one', () => {
    render(<BenchmarkPage />);
    expect(screen.getByRole('heading', { name: 'Benchmark', level: 1 })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Run in this browser' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(screen.getByRole('note').textContent).toContain('does not include the Mergeline CRDT');
  });

  it('names how each engine’s memory was measured and draws no verdict between them', () => {
    render(<BenchmarkPage />);
    const card = screen.getByRole('region', { name: 'Memory after replay' });
    const text = card.textContent ?? '';
    expect(text).toContain('WASM linear memory growth, a high-water mark');
    expect(text).toContain('JS heap growth after a forced garbage collection');
    expect(text).toContain('Measured differently');
    expect(text).not.toMatch(/more memory|less memory|is better|×/);
    expect(within(card).queryByRole('img')).toBeNull();
  });
});
