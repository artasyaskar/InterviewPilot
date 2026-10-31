/**
 * InterviewPilot — Screen Capture & Preprocessing Service
 *
 * Captures the active monitor in volatile RAM (never written to disk) via
 * Electron desktopCapturer, generates compact preview thumbnails for Mobile HUD,
 * computes raw BGRA buffers for 16x16 tile-diffing, and applies dark-mode
 * luminance inversion + contrast enhancement for WinRT Spatial OCR.
 */

export interface ActiveScreenFrame {
  jpegBuffer: Buffer;
  pngBuffer: Buffer;
  dataUrl: string;
  base64: string;
  thumbnailDataUrl: string;
  smallBgra: Buffer;
  smallWidth: number;
  smallHeight: number;
  width: number;
  height: number;
  displayId: string;
  scaleFactor: number;
  timestamp: number;
}

export interface ScreenCaptureProvider {
  captureActiveDisplay(quality?: number): Promise<ActiveScreenFrame>;
  preparePngForOcr(
    pngBuffer: Buffer,
    width: number,
    height: number
  ): {
    pngBase64: string;
    invertedDarkMode: boolean;
    meanLuma: number;
  };
}

function getElectron() {
  // Lazy require allows pure Node test suites to import ScreenContextService safely
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('electron') as typeof import('electron');
}

export class ScreenCaptureService implements ScreenCaptureProvider {
  /**
   * Backward-compatible snapshot API returning JPEG base64 + metadata.
   */
  async capturePrimaryScreen(quality = 85): Promise<{
    dataUrl: string;
    base64: string;
    width: number;
    height: number;
    timestamp: number;
  }> {
    const frame = await this.captureActiveDisplay(quality);
    return {
      dataUrl: frame.dataUrl,
      base64: frame.base64,
      width: frame.width,
      height: frame.height,
      timestamp: frame.timestamp,
    };
  }

  /**
   * Capture the display containing the cursor (fallback primary display) with
   * full-res buffers, compact mobile preview thumbnail, and 320x180 BGRA diff grid.
   */
  async captureActiveDisplay(quality = 85): Promise<ActiveScreenFrame> {
    const { desktopCapturer, screen } = getElectron();
    let targetDisplay = screen.getPrimaryDisplay();
    try {
      const cursor = screen.getCursorScreenPoint();
      targetDisplay = screen.getDisplayNearestPoint(cursor) || targetDisplay;
    } catch {
      // Fallback to primary display if cursor query unavailable
    }

    const { width, height } = targetDisplay.size;
    const targetWidth = Math.min(1920, width);
    const targetHeight = Math.min(1080, height);

    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: targetWidth, height: targetHeight },
      fetchWindowIcons: false,
    });

    if (!sources || sources.length === 0) {
      throw new Error('No screen capture sources found on system.');
    }

    const matchedSource =
      sources.find((s) => s.display_id === String(targetDisplay.id)) || sources[0];

    const fullImg = matchedSource.thumbnail;
    const fullSize = fullImg.getSize();
    if (fullSize.width === 0 || fullSize.height === 0) {
      return {
        jpegBuffer: Buffer.alloc(0),
        pngBuffer: Buffer.alloc(0),
        dataUrl: '',
        base64: '',
        thumbnailDataUrl: '',
        smallBgra: Buffer.alloc(0),
        smallWidth: 0,
        smallHeight: 0,
        width: 0,
        height: 0,
        displayId: String(targetDisplay.id),
        scaleFactor: targetDisplay.scaleFactor || 1,
        timestamp: Date.now(),
      };
    }

    const jpegBuffer = fullImg.toJPEG(quality);
    const pngBuffer = fullImg.toPNG();
    const base64 = jpegBuffer.toString('base64');
    const dataUrl = `data:image/jpeg;base64,${base64}`;

    // Compact preview for Mobile HUD (~18-28 KB)
    const previewImg = fullImg.resize({ width: 520, quality: 'good' });
    const thumbnailDataUrl = `data:image/jpeg;base64,${previewImg.toJPEG(74).toString('base64')}`;

    // Fixed 320x180 BGRA grid for fast 16x16 tile-diff & dHash
    const smallWidth = 320;
    const smallHeight = 180;
    const smallImg = fullImg.resize({ width: smallWidth, height: smallHeight, quality: 'good' });
    const smallBgra = smallImg.toBitmap();

    return {
      jpegBuffer,
      pngBuffer,
      dataUrl,
      base64,
      thumbnailDataUrl,
      smallBgra,
      smallWidth,
      smallHeight,
      width: fullSize.width,
      height: fullSize.height,
      displayId: String(targetDisplay.id),
      scaleFactor: targetDisplay.scaleFactor || 1,
      timestamp: Date.now(),
    };
  }

  /**
   * Prepare an OCR-optimized PNG buffer from a captured frame:
   * If average screen luminance < 112 (dark-mode IDE / terminal / LeetCode dark),
   * invert RGB channels and apply mild contrast stretch so Windows.Media.Ocr
   * reads ==, !=, {}, and small syntax cleanly.
   */
  preparePngForOcr(pngBuffer: Buffer, width: number, height: number): {
    pngBase64: string;
    invertedDarkMode: boolean;
    meanLuma: number;
  } {
    const { nativeImage } = getElectron();
    const img = nativeImage.createFromBuffer(pngBuffer);
    const raw = img.toBitmap();
    const pixelCount = width * height;
    if (pixelCount === 0 || raw.length < pixelCount * 4) {
      return {
        pngBase64: pngBuffer.toString('base64'),
        invertedDarkMode: false,
        meanLuma: 128,
      };
    }

    // Sample every 8th pixel for <1ms luminance estimation
    let lumaSum = 0;
    let samples = 0;
    for (let i = 0; i < raw.length; i += 32) {
      const b = raw[i];
      const g = raw[i + 1];
      const r = raw[i + 2];
      lumaSum += 0.299 * r + 0.587 * g + 0.114 * b;
      samples++;
    }
    const meanLuma = samples > 0 ? lumaSum / samples : 128;

    if (meanLuma >= 112) {
      return {
        pngBase64: pngBuffer.toString('base64'),
        invertedDarkMode: false,
        meanLuma: Math.round(meanLuma),
      };
    }

    // Dark mode detected: invert RGB and slightly sharpen contrast around midpoint
    const out = Buffer.from(raw);
    for (let i = 0; i < out.length; i += 4) {
      for (let c = 0; c < 3; c++) {
        const inv = 255 - out[i + c];
        const stretched = Math.round((inv - 128) * 1.18 + 128);
        out[i + c] = stretched < 0 ? 0 : stretched > 255 ? 255 : stretched;
      }
    }

    const processedImg = nativeImage.createFromBitmap(out, { width, height });
    return {
      pngBase64: processedImg.toPNG().toString('base64'),
      invertedDarkMode: true,
      meanLuma: Math.round(meanLuma),
    };
  }

  /**
   * Crop a specific bounding box from a PNG buffer (for targeted Vision fallback).
   */
  cropRegionToJpegBase64(
    pngBuffer: Buffer,
    bounds: { x: number; y: number; width: number; height: number },
    quality = 80
  ): string {
    const { nativeImage } = getElectron();
    const img = nativeImage.createFromBuffer(pngBuffer);
    const size = img.getSize();
    const x = Math.max(0, Math.min(size.width - 1, Math.round(bounds.x)));
    const y = Math.max(0, Math.min(size.height - 1, Math.round(bounds.y)));
    const width = Math.max(16, Math.min(size.width - x, Math.round(bounds.width)));
    const height = Math.max(16, Math.min(size.height - y, Math.round(bounds.height)));
    const cropped = img.crop({ x, y, width, height });
    return cropped.toJPEG(quality).toString('base64');
  }
}
