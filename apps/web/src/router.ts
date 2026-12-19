import { useSyncExternalStore } from 'react';

export type Route =
  | { readonly name: 'documents' }
  | { readonly name: 'editor'; readonly id: string }
  | { readonly name: 'lab' }
  | { readonly name: 'timeline' }
  | { readonly name: 'benchmark' }
  | { readonly name: 'compare' }
  | { readonly name: 'not-found'; readonly path: string };

const NAVIGATE_EVENT = 'mergeline:navigate';
const DOCUMENT_PATH = /^\/d\/([A-Za-z0-9-]{1,64})\/?$/;

/** Maps a URL path to a route. */
export function parseRoute(pathname: string): Route {
  if (pathname === '/' || pathname === '') return { name: 'documents' };
  if (pathname === '/lab' || pathname === '/lab/') return { name: 'lab' };
  if (pathname === '/timeline' || pathname === '/timeline/') return { name: 'timeline' };
  if (pathname === '/benchmark' || pathname === '/benchmark/') return { name: 'benchmark' };
  if (pathname === '/compare' || pathname === '/compare/') return { name: 'compare' };
  const match = DOCUMENT_PATH.exec(pathname);
  if (match?.[1]) return { name: 'editor', id: match[1] };
  return { name: 'not-found', path: pathname };
}

/** URL path of a route. */
export function routePath(route: Route): string {
  switch (route.name) {
    case 'documents':
      return '/';
    case 'editor':
      return `/d/${encodeURIComponent(route.id)}`;
    case 'lab':
      return '/lab';
    case 'timeline':
      return '/timeline';
    case 'benchmark':
      return '/benchmark';
    case 'compare':
      return '/compare';
    case 'not-found':
      return route.path;
  }
}

export function navigate(path: string, options: { replace?: boolean } = {}): void {
  if (path === window.location.pathname) return;
  if (options.replace) window.history.replaceState(null, '', path);
  else window.history.pushState(null, '', path);
  window.dispatchEvent(new Event(NAVIGATE_EVENT));
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener('popstate', onChange);
  window.addEventListener(NAVIGATE_EVENT, onChange);
  return () => {
    window.removeEventListener('popstate', onChange);
    window.removeEventListener(NAVIGATE_EVENT, onChange);
  };
}

const getPathname = () => window.location.pathname;

/** Current route; re-renders on history navigation. */
export function useRoute(): Route {
  const pathname = useSyncExternalStore(subscribe, getPathname, getPathname);
  return parseRoute(pathname);
}
