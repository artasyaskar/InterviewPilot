/**
 * InterviewPilot — Screen Capture Service
 *
 * Silent, high-resolution screen capture engine running in the Electron Main process.
 * Captures the primary display or target window without opening any visible UI,
 * enabling multimodal vision models to analyze coding challenges, LeetCode, IDEs, or whiteboard prompts.
 */

import { desktopCapturer, screen } from 'electron';

export class ScreenCaptureService {
  /**
   * Capture a silent snapshot of the primary display.
   *
   * @param quality JPEG compression quality (1-100), default 85
   * @returns Object containing base64 data URL and metadata
   */
  async capturePrimaryScreen(quality = 85): Promise<{
    dataUrl: string;
    base64: string;
    width: number;
    height: number;
    timestamp: number;
  }> {
    const primaryDisplay = screen.getPrimaryDisplay();
    const { width, height } = primaryDisplay.size;

    // Electron desktopCapturer thumbnail size
    // Using 1920x1080 bounding box preserves aspect ratio and sharp code legibility
    const targetWidth = Math.min(1920, width);
    const targetHeight = Math.min(1080, height);

    console.log(`[ScreenCapture] Capturing primary screen (${width}x${height} -> max ${targetWidth}x${targetHeight})...`);

    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: {
        width: targetWidth,
        height: targetHeight,
      },
      fetchWindowIcons: false,
    });

    if (!sources || sources.length === 0) {
      throw new Error('No screen capture sources found on system.');
    }

    // Match primary display ID or default to the first screen source
    const primarySource =
      sources.find((s) => s.display_id === String(primaryDisplay.id)) ||
      sources[0];

    const thumbnail = primarySource.thumbnail;
    const jpegBuffer = thumbnail.toJPEG(quality);
    const base64 = jpegBuffer.toString('base64');
    const dataUrl = `data:image/jpeg;base64,${base64}`;

    console.log(`[ScreenCapture] Snapshot captured successfully (${(jpegBuffer.length / 1024).toFixed(1)} KB)`);

    return {
      dataUrl,
      base64,
      width: thumbnail.getSize().width,
      height: thumbnail.getSize().height,
      timestamp: Date.now(),
    };
  }
}
