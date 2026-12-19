import { useSyncExternalStore } from 'react';
import type { History } from './history';

/** Session storage key of the recording the timeline shows; it survives a reload of the tab. */
const STORAGE_KEY = 'mergeline:timeline';

const listeners = new Set<() => void>();
let current: History | null | undefined;

const toBase64 = (bytes: Uint8Array) => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};

const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

/** JSON for a recording; update bytes as base64. */
export function serializeHistory(history: History): string {
  return JSON.stringify({
    ...history,
    base: toBase64(history.base),
    updates: history.updates.map((update) => ({ ...update, update: toBase64(update.update) })),
  });
}

/** Reads {@link serializeHistory} output; `null` if it is not a recording. */
export function parseHistory(text: string): History | null {
  try {
    const raw = JSON.parse(text) as Omit<History, 'base' | 'updates'> & {
      base: string;
      updates: (Omit<History['updates'][number], 'update'> & { update: string })[];
    };
    if (typeof raw.base !== 'string' || !Array.isArray(raw.updates)) return null;
    return {
      ...raw,
      base: fromBase64(raw.base),
      updates: raw.updates.map((update) => ({ ...update, update: fromBase64(update.update) })),
    };
  } catch {
    return null;
  }
}

function read(): History | null {
  if (current !== undefined) return current;
  try {
    const stored = sessionStorage.getItem(STORAGE_KEY);
    current = stored ? parseHistory(stored) : null;
  } catch {
    current = null;
  }
  return current;
}

/** Hands a recording to the timeline. */
export function setTimelineHistory(history: History): void {
  current = history;
  try {
    sessionStorage.setItem(STORAGE_KEY, serializeHistory(history));
  } catch {
    // Too large for session storage, or storage is off: it stays in memory for this page.
  }
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The recording the timeline shows, or `null` before one was handed over. */
export function useTimelineHistory(): History | null {
  return useSyncExternalStore(subscribe, read, () => null);
}
