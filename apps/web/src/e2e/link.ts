import { decodeSecret, encodeSecret } from '@mergeline/sync/e2e';
import { parseRoute, routePath } from '../router';
import { stageKey } from './keyStore';

/** The share link of an encrypted document: the key travels in the fragment after `#k=`. */
export function shareLink(origin: string, docId: string, secret: Uint8Array): ShareLink {
  const base = `${origin}${routePath({ name: 'editor', id: docId })}`;
  return { base, key: `#k=${encodeSecret(secret)}`, full: `${base}#k=${encodeSecret(secret)}` };
}

export interface ShareLink {
  /** Origin and path: what the relay and every server may see. */
  readonly base: string;
  /** `#k=…`: never sent to any server. */
  readonly key: string;
  readonly full: string;
}

/** Reads a secret from `#k=…` (or `k=…` without the hash). */
export function secretFromFragment(hash: string): Uint8Array | undefined {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const value = params.get('k');
  return value === null ? undefined : decodeSecret(value);
}

/**
 * Reads a pasted link or bare key for `docId`. A link must point at the same document; anything
 * else, or a malformed key, gives `undefined`.
 */
export function secretFromInput(input: string, docId: string): Uint8Array | undefined {
  const text = input.trim();
  const bare = decodeSecret(text.replace(/^#?k=/, ''));
  if (bare) return bare;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  const route = parseRoute(url.pathname);
  if (route.name !== 'editor' || route.id !== docId) return undefined;
  return secretFromFragment(url.hash);
}

export interface CapturedKey {
  readonly docId: string;
  readonly secret: Uint8Array;
}

/**
 * Takes the key out of the address bar before anything else runs: the fragment is removed with
 * `history.replaceState`, so it stays neither in the address bar nor in the session history. A
 * fragment that is not a valid key for a document route is removed too, without being kept.
 */
export function captureKeyFromLocation(
  location: Pick<Location, 'pathname' | 'search' | 'hash'> = window.location,
  history: Pick<History, 'replaceState' | 'state'> = window.history,
): CapturedKey | undefined {
  if (!/(^#|&)k=/.test(location.hash)) return undefined;
  const route = parseRoute(location.pathname);
  const secret = secretFromFragment(location.hash);
  history.replaceState(history.state, '', `${location.pathname}${location.search}`);
  return route.name === 'editor' && secret ? { docId: route.id, secret } : undefined;
}

let stored: Promise<void> = Promise.resolve();

/**
 * Keeps a captured key; {@link capturedKeyStored} resolves once it is in IndexedDB. The key is
 * staged, not trusted: it replaces this browser's key only after the relay accepts it.
 */
export function rememberCapturedKey(captured: CapturedKey | undefined): void {
  if (!captured) return;
  const previous = stored;
  stored = previous
    .then(() => stageKey(captured.docId, captured.secret))
    .then(
      () => undefined,
      () => undefined,
    );
}

export function capturedKeyStored(): Promise<void> {
  return stored;
}

/**
 * Captures a key whenever one reaches the address bar: at startup, and on every same-document
 * fragment change or history navigation afterwards (a pasted link, the back button). Returns a
 * function that stops listening.
 */
export function watchLocationForKeys(target: Window = window): () => void {
  const capture = () =>
    rememberCapturedKey(captureKeyFromLocation(target.location, target.history));
  capture();
  target.addEventListener('hashchange', capture);
  target.addEventListener('popstate', capture);
  return () => {
    target.removeEventListener('hashchange', capture);
    target.removeEventListener('popstate', capture);
  };
}
