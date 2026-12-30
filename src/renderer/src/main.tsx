import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { HudView } from './components/HudView';
import { initThemeSync } from './utils/theme';
import './styles/index.css';

// Apply stored/system theme synchronously before first paint (CSP-safe: zero inline script).
initThemeSync();

const isHudRoute = window.location.hash === '#hud';

if (isHudRoute) {
  document.body.classList.add('hud-body');
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>{isHudRoute ? <HudView /> : <App />}</React.StrictMode>,
);
