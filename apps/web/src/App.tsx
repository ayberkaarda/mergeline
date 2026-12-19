import { lazy, Suspense } from 'react';
import { Link } from './components/Link';
import { UpdateBanner } from './components/UpdateBanner';
import { appInfo } from './appInfo';
import { DocumentListPage } from './pages/DocumentListPage';
import { useRoute } from './router';
import { StoreProvider } from './storeContext';

// The editor pulls in ProseMirror and Yjs; keep it out of the list page's initial chunk.
const EditorPage = lazy(() =>
  import('./pages/EditorPage').then((module) => ({ default: module.EditorPage })),
);

export function App() {
  const route = useRoute();

  return (
    <div className="app">
      <header className="app-header">
        <Link to="/" className="app-header__brand" aria-label={`${appInfo.name} home`}>
          <img className="app-header__logo" src="/favicon.svg" alt="" width={24} height={24} />
          <span className="app-header__name">{appInfo.name}</span>
        </Link>
        <span className="app-header__tagline">{appInfo.tagline}</span>
      </header>
      <UpdateBanner />
      <main className="app-main">
        <StoreProvider>
          {route.name === 'documents' && <DocumentListPage />}
          {route.name === 'editor' && (
            <Suspense fallback={<p className="app-status">Loading editor�</p>}>
              <EditorPage id={route.id} />
            </Suspense>
          )}
          {route.name === 'not-found' && (
            <section className="not-found">
              <h1>Page not found</h1>
              <Link to="/" className="button">
                Back to documents
              </Link>
            </section>
          )}
        </StoreProvider>
      </main>
    </div>
  );
}
