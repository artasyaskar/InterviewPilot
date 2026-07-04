/**
 * InterviewPilot — Coach Window
 *
 * Creates a secondary BrowserWindow for the AI coach overlay.
 * Features:
 * - Positions on secondary monitor when available
 * - Always-on-top for overlay use during interviews
 * - Same security model as main window
 */

import { app, BrowserWindow, screen } from 'electron';
import path from 'path';

export function createCoachWindow(parentWindow?: BrowserWindow): BrowserWindow {
  const displays = screen.getAllDisplays();
  const primaryDisplay = screen.getPrimaryDisplay();

  // Prefer secondary monitor for the coach window
  const targetDisplay =
    displays.length > 1
      ? displays.find((d) => d.id !== primaryDisplay.id) || primaryDisplay
      : primaryDisplay;

  const windowWidth = Math.min(
    600,
    Math.floor(targetDisplay.workAreaSize.width * 0.4)
  );
  const windowHeight = Math.min(
    800,
    Math.floor(targetDisplay.workAreaSize.height * 0.8)
  );

  const coachWindow = new BrowserWindow({
    width: windowWidth,
    height: windowHeight,
    // Position at the right edge of the target display
    x: targetDisplay.workArea.x + targetDisplay.workArea.width - windowWidth - 20,
    y: targetDisplay.workArea.y + 20,
    title: 'InterviewPilot Coach',
    backgroundColor: '#0a0a12',

    webPreferences: {
      preload: path.join(__dirname, '../preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,
    },

    alwaysOnTop: true,
    show: false,
    parent: parentWindow || undefined,
    autoHideMenuBar: true,
    transparent: false,
    frame: true,
  });

  coachWindow.once('ready-to-show', () => {
    coachWindow.show();
  });

  const isDev = !app.isPackaged;

  if (isDev) {
    coachWindow.loadURL('http://localhost:5173/#/interview');
  } else {
    coachWindow.loadFile(path.join(__dirname, '../../../dist/index.html'), {
      hash: '/interview',
    });
  }

  return coachWindow;
}
