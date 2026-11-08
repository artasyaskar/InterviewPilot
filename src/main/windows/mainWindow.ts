/**
 * InterviewPilot — Main Window Configuration
 *
 * Creates the primary BrowserWindow with:
 * - Secure webPreferences (contextIsolation, no nodeIntegration)
 * - Responsive sizing based on display
 * - Dev/production URL loading
 * - Graceful show (ready-to-show)
 */

import { app, BrowserWindow, screen } from 'electron';
import path from 'path';

export function createMainWindow(isHeadless = false): BrowserWindow {
  const { width: screenWidth, height: screenHeight } =
    screen.getPrimaryDisplay().workAreaSize;

  // Size the window to ~85% of the screen, capped at reasonable max
  const windowWidth = Math.min(1400, Math.floor(screenWidth * 0.85));
  const windowHeight = Math.min(900, Math.floor(screenHeight * 0.85));

  const mainWindow = new BrowserWindow({
    width: windowWidth,
    height: windowHeight,
    minWidth: 320,
    minHeight: 200,
    center: true,
    title: 'InterviewPilot',
    backgroundColor: '#0a0a12',

    webPreferences: {
      preload: path.join(__dirname, '../preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // Required for preload to access Node APIs
      webSecurity: true,
      backgroundThrottling: false, // Never throttle audio or timers when window is hidden
    },

    // Avoid white flash: show only when content is ready
    show: false,
    skipTaskbar: isHeadless,
    titleBarStyle: 'default',
    autoHideMenuBar: true,
  });

  // Handle zooming using standard browser keyboard shortcuts (Ctrl + =, Ctrl + -, Ctrl + 0)
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.control && input.type === 'keyDown') {
      if (input.key === '=' || input.key === '+') {
        const currentZoom = mainWindow.webContents.getZoomLevel();
        mainWindow.webContents.setZoomLevel(Math.min(currentZoom + 0.5, 3.0));
        event.preventDefault();
      } else if (input.key === '-') {
        const currentZoom = mainWindow.webContents.getZoomLevel();
        mainWindow.webContents.setZoomLevel(Math.max(currentZoom - 0.5, -2.0));
        event.preventDefault();
      } else if (input.key === '0') {
        mainWindow.webContents.setZoomLevel(0);
        event.preventDefault();
      } else if (input.key.toLowerCase() === 'h') {
        const currentOpacity = mainWindow.getOpacity();
        mainWindow.setOpacity(currentOpacity < 0.9 ? 1.0 : 0.3);
        event.preventDefault();
      }
    }
  });

  // Show window after renderer paints first frame
  mainWindow.once('ready-to-show', () => {
    if (!isHeadless) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  // Load content — Vite dev server when NODE_ENV=development, else built dist/index.html
  const isDev = process.env.NODE_ENV === 'development' && !app.isPackaged;
  const distHtml = path.join(__dirname, '../../../dist/index.html');

  if (isDev) {
    const url = isHeadless ? 'http://localhost:5173/#/interview' : 'http://localhost:5173';
    mainWindow.loadURL(url);
    if (!isHeadless) {
      mainWindow.webContents.openDevTools({ mode: 'detach' });
    }
  } else {
    if (isHeadless) {
      mainWindow.loadFile(distHtml, { hash: '/interview' });
    } else {
      mainWindow.loadFile(distHtml);
    }
  }

  // Log load failures for debugging
  mainWindow.webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription) => {
      console.error(
        `[MainWindow] Load failed: ${errorDescription} (code ${errorCode})`
      );
    }
  );

  return mainWindow;
}
