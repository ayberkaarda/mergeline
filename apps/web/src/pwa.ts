import { registerSW } from 'virtual:pwa-register';

/**
 * Registers the service worker that precaches the app shell. New versions activate on the next
 * load; documents live in IndexedDB, so an update never touches user data.
 */
export function registerServiceWorker(): void {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  registerSW({ immediate: true });
}
