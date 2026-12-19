import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

/** --surface-0 of the default (dark) theme. */
const BACKGROUND = '#0d0f11';
/** The relay behind the dev and preview proxies; scripts may point it elsewhere. */
const RELAY_URL = process.env.MERGELINE_RELAY_URL ?? 'http://127.0.0.1:8787';

/** Same-origin relay paths, as nginx serves them in Compose. */
const relayProxy = {
  '/rooms/': { target: RELAY_URL, ws: true },
  '/healthz': { target: RELAY_URL },
  '/token': { target: RELAY_URL },
};

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      // Registration happens in src/pwa.ts so it can be skipped outside secure contexts.
      injectRegister: false,
      // Updates wait for the user and for pending writes; nothing reloads on its own.
      registerType: 'prompt',
      includeAssets: ['favicon.svg', 'icons/apple-touch-icon.png'],
      manifest: {
        id: '/',
        name: 'Mergeline',
        short_name: 'Mergeline',
        description: 'Local-first collaborative editor with a CRDT merge visualizer.',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        background_color: BACKGROUND,
        theme_color: BACKGROUND,
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          {
            src: '/icons/maskable-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      workbox: {
        // Latin font subsets are precached so offline reloads keep the type; others load on demand.
        // The Mergeline CRDT module is precached too, so its lab engine works offline.
        globPatterns: ['**/*.{js,css,html,svg,png,webmanifest,wasm}', '**/*-latin-*.woff2'],
        navigateFallback: '/index.html',
        // Relay endpoints must always hit the network.
        navigateFallbackDenylist: [/^\/rooms\//, /^\/healthz(?:\?|$)/, /^\/token(?:\?|$)/],
        cleanupOutdatedCaches: true,
        // The first install controls the open page at once; later versions wait for the prompt.
        clientsClaim: true,
      },
    }),
  ],
  build: {
    // The editor vendor chunk (ProseMirror) is slightly above the default; all chunks are precached.
    chunkSizeWarningLimit: 600,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
            { name: 'prosemirror', test: /node_modules[\\/](@tiptap|prosemirror-[a-z-]+)[\\/]/ },
            { name: 'yjs', test: /node_modules[\\/](yjs|y-[a-z]+|lib0)[\\/]/ },
          ],
        },
      },
    },
  },
  server: { port: 5173, strictPort: true, proxy: relayProxy },
  preview: { port: 4173, strictPort: true, proxy: relayProxy },
});
