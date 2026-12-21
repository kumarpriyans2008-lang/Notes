import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';
import './index.css';

// Clean up any stale dev-mode service worker left from earlier builds so preview never caches a dead page
if (import.meta.env.DEV && 'serviceWorker' in navigator) {
  navigator.serviceWorker
    .getRegistrations()
    .then((regs) => {
      for (const reg of regs) {
        if (reg.active?.scriptURL?.includes('dev-sw') || reg.installing?.scriptURL?.includes('dev-sw')) {
          void reg.unregister();
        }
      }
    })
    .catch(() => {});
}

// Recover cleanly once if a stale cached HTML tries to import an old hashed chunk after a deploy
const CHUNK_RELOAD_KEY = 'notes_chunk_reload_once';
window.addEventListener('vite:preloadError', () => {
  try {
    if (!sessionStorage.getItem(CHUNK_RELOAD_KEY)) {
      sessionStorage.setItem(CHUNK_RELOAD_KEY, '1');
      window.location.reload();
    }
  } catch {
    // ignore storage errors
  }
});

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>
);
