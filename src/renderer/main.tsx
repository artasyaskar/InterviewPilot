/**
 * InterviewPilot — Renderer Entry Point
 *
 * Bootstraps the React application within Electron's renderer process.
 */

import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles/globals.css';
import { setupWebBridge } from './webBridge';

// Polyfill electronAPI if running in browser / mobile device
setupWebBridge();

const rootElement = document.getElementById('root');

if (!rootElement) {
  throw new Error(
    'Root element not found. Ensure index.html contains <div id="root"></div>'
  );
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
