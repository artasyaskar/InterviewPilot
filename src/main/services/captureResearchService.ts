/**
 * InterviewPilot — Capture Research Service
 *
 * Educational service that demonstrates Electron's screen-capture
 * and content-protection APIs. Gathers information about:
 * - Connected displays (screen.getAllDisplays)
 * - Application windows (BrowserWindow.getAllWindows)
 * - Available capture sources (desktopCapturer.getSources)
 *
 * This is for learning purposes only. It does not attempt to
 * bypass or evade any screen-sharing software.
 */

import { BrowserWindow, desktopCapturer, screen } from 'electron';
import type { CaptureStatus, DisplayInfo, CaptureSource } from '../../shared/types';

export class CaptureResearchService {
  /**
   * Gather comprehensive capture research information.
   */
  async getStatus(mainWindow: BrowserWindow | null): Promise<CaptureStatus> {
    const [displays, sources] = await Promise.all([
      this.getDisplayInfo(),
      this.getCaptureSources(),
    ]);

    const windowCount = BrowserWindow.getAllWindows().length;

    // Content protection status is tracked via settings.
    // Electron doesn't provide a getter for this property.
    const contentProtection = false;

    return {
      contentProtection,
      displayCount: displays.length,
      displays,
      windowCount,
      sources,
    };
  }

  /**
   * Enumerate all connected displays with detailed information.
   * Uses Electron's screen module which wraps native display APIs.
   */
  private getDisplayInfo(): DisplayInfo[] {
    const displays = screen.getAllDisplays();

    return displays.map((display) => ({
      id: display.id,
      label: display.label || `Display ${display.id}`,
      bounds: {
        x: display.bounds.x,
        y: display.bounds.y,
        width: display.bounds.width,
        height: display.bounds.height,
      },
      scaleFactor: display.scaleFactor,
      rotation: display.rotation,
      internal: display.internal,
    }));
  }

  /**
   * Enumerate all available desktop capture sources.
   * Returns both screen sources and individual window sources
   * with thumbnail previews.
   */
  private async getCaptureSources(): Promise<CaptureSource[]> {
    try {
      const sources = await desktopCapturer.getSources({
        types: ['window', 'screen'],
        thumbnailSize: { width: 320, height: 180 },
        fetchWindowIcons: true,
      });

      return sources.map((source) => ({
        id: source.id,
        name: source.name,
        thumbnailDataUrl: source.thumbnail.toDataURL(),
        displayId: source.display_id,
        appIconDataUrl: source.appIcon
          ? source.appIcon.toDataURL()
          : undefined,
      }));
    } catch (error) {
      console.error('[CaptureResearch] Failed to enumerate sources:', error);
      return [];
    }
  }
}
