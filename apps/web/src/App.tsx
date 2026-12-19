import { lazy, Suspense } from 'react';
import { Link } from './components/Link';
import { ThemeToggle } from './components/ThemeToggle';
import { UpdateBanner } from './components/UpdateBanner';
import { appInfo } from './appInfo';
import { DocumentListPage } from './pages/DocumentListPage';
import { type Route, routePath, useRoute } from './router';
import { StoreProvider } from './storeContext';
import { BrandMark, Icon, type IconName } from './ui';

// The editor pulls in ProseMirror and Yjs; keep it out of the list page's initial chunk.
const EditorPage = lazy(() =>
  import('./pages/EditorPage').then((module) => ({ default: module.EditorPage })),
);
const LabPage = lazy(() =>
  import('./pages/LabPage').then((module) => ({ default: module.LabPage })),
);
const BenchmarkPage = lazy(() =>
  import('./pages/BenchmarkPage').then((module) => ({ default: module.BenchmarkPage })),
);
const TimelinePage = lazy(() =>
  import('./pages/TimelinePage').then((module) => ({ default: module.TimelinePage })),
);
const ComparePage = lazy(() =>
  import('./pages/ComparePage').then((module) => ({ default: module.ComparePage })),
);

interface NavItem {
  readonly label: string;
  readonly icon: IconName;
  /** Set once the section exists; until then the entry is shown but not a link. */
  readonly path?: string;
  readonly matches?: (route: Route) => boolean;
}

const NAV: readonly NavItem[] = [
  {
    label: 'Documents',
    icon: 'document',
    path: routePath({ name: 'documents' }),
    matches: (route) => route.name === 'documents' || route.name === 'editor',
  },
  {
    label: 'Lab',
    icon: 'lab',
    path: routePath({ name: 'lab' }),
    matches: (route) => route.name === 'lab',
  },
  {
    label: 'Timeline',
    icon: 'timeline',
    path: routePath({ name: 'timeline' }),
    matches: (route) => route.name === 'timeline',
  },
  {
    label: 'Benchmark',
    icon: 'benchmark',
    path: routePath({ name: 'benchmark' }),
    matches: (route) => route.name === 'benchmark',
  },
  {
    label: 'OT vs CRDT',
    icon: 'compare',
    path: routePath({ name: 'compare' }),
    matches: (route) => route.name === 'compare',
  },
];

/** Which pane leads on narrow screens: the list, or the page next to it. */
const viewOf = (route: Route) => (route.name === 'documents' ? 'list' : 'page');

export function App() {
  const route = useRoute();

  return (
    <div className="sc-app ml-root app">
      <header className="sc-top app-header">
        <Link to="/" className="sc-brand app-header__brand" aria-label={`${appInfo.name} home`}>
          <BrandMark />
          <span className="app-header__name">{appInfo.name}</span>
        </Link>
        <nav className="sc-nav" aria-label="Main">
          {NAV.map((item) =>
            item.path ? (
              <Link
                key={item.label}
                to={item.path}
                aria-current={item.matches?.(route) ? 'page' : undefined}
              >
                <Icon name={item.icon} />
                {item.label}
              </Link>
            ) : (
              <span
                key={item.label}
                className="sc-nav__soon"
                aria-disabled="true"
                title="Not available yet"
              >
                <Icon name={item.icon} />
                {item.label}
              </span>
            ),
          )}
        </nav>
        <span className="sc-spacer" />
        {route.name === 'lab' && (
          <span className="lab-topnote">Simulated in this tab · no real network</span>
        )}
        <ThemeToggle />
      </header>
      <UpdateBanner />
      {/* The store outlives page changes, so an editor leaving for the lab can still save its
          pending title and content before anything closes. */}
      <StoreProvider>
        {route.name === 'lab' ? (
          <div className="sc-body app-body lab-body">
            <Suspense fallback={<p className="app-status">Loading the lab…</p>}>
              <LabPage />
            </Suspense>
          </div>
        ) : route.name === 'timeline' ? (
          <Suspense fallback={<p className="app-status">Loading the timeline…</p>}>
            <TimelinePage />
          </Suspense>
        ) : route.name === 'benchmark' ? (
          <Suspense fallback={<p className="app-status">Loading the benchmark…</p>}>
            <BenchmarkPage />
          </Suspense>
        ) : route.name === 'compare' ? (
          <Suspense fallback={<p className="app-status">Loading the comparison…</p>}>
            <ComparePage />
          </Suspense>
        ) : (
          <Workspace route={route} />
        )}
      </StoreProvider>
    </div>
  );
}

/** Documents list and the editor, which share the document store. */
function Workspace({ route }: { readonly route: Route }) {
  return (
    <div className="sc-body app-body" data-view={viewOf(route)}>
      <DocumentListPage currentId={route.name === 'editor' ? route.id : undefined} />
      <main className="sc-main app-main">
        {route.name === 'documents' && <NoDocumentOpen />}
        {route.name === 'editor' && (
          <Suspense fallback={<p className="app-status">Loading editor…</p>}>
            <EditorPage id={route.id} />
          </Suspense>
        )}
        {route.name === 'not-found' && (
          <section className="notice not-found">
            <h1 className="notice__title">Page not found</h1>
            <p className="notice__text">Nothing lives at this address.</p>
            <div className="notice__actions">
              <Link to="/" className="button">
                Back to documents
              </Link>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}

/** Main pane while no document is open (desktop; phones show the list instead). */
function NoDocumentOpen() {
  return (
    <section className="notice notice--empty" aria-label="No document open">
      <span className="notice__icon">
        <Icon name="document" />
      </span>
      <p className="notice__title">No document open</p>
      <p className="notice__text">
        Pick one from the list or start a new one. Documents live in this browser and keep working
        offline.
      </p>
    </section>
  );
}
