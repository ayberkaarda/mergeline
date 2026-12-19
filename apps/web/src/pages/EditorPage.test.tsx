// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { DocumentStore, yjsEngine } from '@mergeline/editor';
import { act, cleanup, render, screen } from '@testing-library/react';
import { Suspense } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

let store: DocumentStore;
vi.mock('../storeContext', async (original) => ({
  ...(await original<object>()),
  useStore: () => store,
}));

const { EditorPage } = await import('./EditorPage');

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)));

afterEach(cleanup);

describe('EditorPage', () => {
  it('drops the deleted notice when another document is opened', async () => {
    store = await DocumentStore.open({ engine: yjsEngine, databaseName: 'editor-page-deleted' });
    const first = await store.create('First');
    const second = await store.create('Second');
    // The workspace keeps the page mounted while the route changes.
    const view = (id: string) => (
      <Suspense fallback={<p>Loading editor…</p>}>
        <EditorPage id={id} />
      </Suspense>
    );
    const { rerender } = render(view(first.id));
    await act(() => store.delete(first.id));
    expect(screen.getByRole('heading', { name: 'Document deleted' })).toBeTruthy();

    rerender(view(second.id));
    await settle();
    expect(screen.queryByRole('heading', { name: 'Document deleted' })).toBeNull();
    store.close();
  });
});
