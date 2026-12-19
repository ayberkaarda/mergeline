import '@fontsource-variable/instrument-sans';
import '@fontsource-variable/jetbrains-mono';
import '@fontsource-variable/newsreader/opsz.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { watchLocationForKeys } from './e2e/link';
import { registerServiceWorker } from './pwa';
import { initTheme } from './theme';
import './styles/index.css';

// A share link's key leaves the address bar (and the session history) before anything else, and
// again whenever one arrives later through a fragment change or history navigation.
watchLocationForKeys();

// Before the first render, so the app never paints in the wrong theme.
initTheme();

const container = document.getElementById('root');
if (!container) {
  throw new Error('Root element #root not found');
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

registerServiceWorker();
