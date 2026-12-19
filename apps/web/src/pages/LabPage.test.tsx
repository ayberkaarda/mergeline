// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LabPage } from './LabPage';

// A build made without the Rust toolchain: no WebAssembly CRDT.
vi.mock('../lab/crdt/wasm', () => ({
  crdtIncluded: false,
  loadCrdt: () => Promise.resolve(false),
}));

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

describe('LabPage without the Mergeline CRDT', () => {
  it('says the engine is not included and keeps the engine switch', () => {
    window.history.replaceState(null, '', '/lab?engine=mergeline');
    render(<LabPage />);
    expect(screen.getByRole('alert').textContent).toContain(
      'This build of the app does not include the Mergeline CRDT',
    );
    expect(screen.getByRole('button', { name: 'Yjs engine' })).toBeTruthy();
  });
});
