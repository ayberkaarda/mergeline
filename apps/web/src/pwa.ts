import { registerSW } from 'virtual:pwa-register';
import { useSyncExternalStore } from 'react';
import { flushPendingWork } from './pendingWork';

/**
 * Service worker registration with prompted updates. A new version waits until the user accepts
 * it, and the page only reloads after every open document and title draft has been stored.
 */
let updateAvailable = false;
let applyUpdate: ((reload?: boolean) => Promise<void>) | null = null;
const listeners = new Set<() => void>();

function setUpdateAvailable(value: boolean): void {
  updateAvailable = value;
  for (const listener of listeners) listener();
}

export function registerServiceWorker(): void {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  applyUpdate = registerSW({
    immediate: true,
    onNeedRefresh: () => setUpdateAvailable(true),
  });
}

/** Stores pending work, then activates the waiting service worker and reloads. */
export async function installUpdate(): Promise<void> {
  if (!applyUpdate) return;
  await flushPendingWork();
  await applyUpdate(true);
}

export function dismissUpdate(): void {
  setUpdateAvailable(false);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const getSnapshot = () => updateAvailable;

export function useUpdateAvailable(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
