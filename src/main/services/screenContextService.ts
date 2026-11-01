/**
 * InterviewPilot — Multi-Layer Screen Context Intelligence Service
 *
 * Maintains the single source of truth `ScreenContextEnvelope` on the laptop:
 * - Persistent Windows native worker (tools/win-screen-worker.ps1) for
 *   foreground HWND/process/title, UIAutomation text, and Windows.Media.Ocr
 * - Multi-signal change detector: foreground window switch + editor push +
 *   16x16 grid tile luma/edge diff + dHash + periodic refresh
 * - Dynamic spatial region clustering & X-offset Python indentation reconstruction
 * - Volatile RAM ring buffer (last 5 screenshots; zero disk writes)
 * - Optional Gemini 2.5 Flash targeted Vision crop fallback
 */

import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  EditorBridgeContext,
  ScreenContextEnvelope,
  ScreenRegion,
  ScreenRegionLine,
  ScreenTriggerReason,
  Settings,
} from '../../shared/types';
import type { ActiveScreenFrame, ScreenCaptureProvider } from './screenCaptureService';
import { generateOpaqueId, sanitizeSecrets } from './securityUtils';
import { monotonicNowMs } from '../../shared/monotonicClock';

interface TileStats {
  luma: Float32Array;
  edge: Float32Array;
  grayPixels: Uint8Array;
  width: number;
  height: number;
}

interface WorkerOcrWord {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

interface WorkerOcrLine {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  words?: WorkerOcrWord[];
}

export class ScreenContextService {
  private captureService: ScreenCaptureProvider;
  private sessionId: string;
  private sequenceId = 0;
  private latestEnvelope: ScreenContextEnvelope | null = null;
  private envelopeHistory: ScreenContextEnvelope[] = [];
  private latestEditorContext: EditorBridgeContext | null = null;
  private frameRingBuffer = new Map<string, { jpeg: Buffer; png: Buffer; width: number; height: number }>();

  // Multi-signal change detection state
  private prevTiles: TileStats | null = null;
  private prevHwnd = '';
  private prevTitle = '';
  private lastOcrAt = 0;
  private monitorTimer: NodeJS.Timeout | null = null;
  private startupTimer: NodeJS.Timeout | null = null;
  private captureInFlight: Promise<ScreenContextEnvelope> | null = null;

  // Persistent PowerShell WinRT worker
  private worker: ChildProcessWithoutNullStreams | null = null;
  private workerReady = false;
  private workerLineBuffer = '';
  private pendingRequests = new Map<
    string,
    { resolve: (val: any) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private reqCounter = 0;

  // Optional Gemini VLM key
  private geminiApiKey = '';

  // Callback pushed to MobileServer & Electron renderer
  public onContextUpdated?: (envelope: ScreenContextEnvelope) => void;

  constructor(captureService: ScreenCaptureProvider, sessionId?: string) {
    this.captureService = captureService;
    this.sessionId = sessionId || `sess_${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  }

  configure(settings: Partial<Settings>): void {
    const envKey = process.env.GEMINI_API_KEY || '';
    this.geminiApiKey = settings.geminiApiKey || envKey || '';
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getLatestEnvelope(): ScreenContextEnvelope | null {
    if (!this.latestEnvelope) return null;
    const capturedMs = Date.parse(this.latestEnvelope.captured_at);
    return {
      ...this.latestEnvelope,
      context_freshness_ms: Number.isFinite(capturedMs) ? Math.max(0, Date.now() - capturedMs) : 0,
    };
  }

  /**
   * Matches an interviewer speech turn `[turnMonoStartMs, turnMonoEndMs]` against the bounded
   * envelope history ring. Rejects stale screen captures (`ageMs > maxAgeMs`) so old OCR never
   * biases domain detection or overrides fresh spoken interviewer audio.
   */
  getEnvelopeForTimeWindow(
    turnMonoStartMs?: number,
    turnMonoEndMs?: number,
    options?: { maxAgeMs?: number; lookbackMs?: number; lookaheadMs?: number }
  ): { envelope: ScreenContextEnvelope | null; isFresh: boolean; ageMs: number; reason: string } {
    const candidates =
      this.envelopeHistory.length > 0
        ? this.envelopeHistory
        : this.latestEnvelope
        ? [this.latestEnvelope]
        : [];
    if (candidates.length === 0) {
      return { envelope: null, isFresh: false, ageMs: Infinity, reason: 'no_screen_captured' };
    }

    const maxAgeMs = options?.maxAgeMs ?? 15_000;
    const lookbackMs = options?.lookbackMs ?? 10_000;
    const lookaheadMs = options?.lookaheadMs ?? 2500;
    const refEndMono =
      typeof turnMonoEndMs === 'number' && Number.isFinite(turnMonoEndMs)
        ? turnMonoEndMs
        : monotonicNowMs();
    const refStartMono =
      typeof turnMonoStartMs === 'number' && Number.isFinite(turnMonoStartMs)
        ? turnMonoStartMs
        : refEndMono;

    let bestEnv: ScreenContextEnvelope | null = null;
    let bestScore = Infinity;
    let bestAgeMs = Infinity;

    for (let i = candidates.length - 1; i >= 0; i--) {
      const env = candidates[i];
      const envMono =
        typeof env.monotonic_ms === 'number'
          ? env.monotonic_ms
          : typeof env.context_freshness_ms === 'number'
          ? Math.max(0, refEndMono - env.context_freshness_ms)
          : refEndMono;
      const ageMs = refEndMono - envMono;
      const withinWindow =
        envMono >= refStartMono - lookbackMs && envMono <= refEndMono + lookaheadMs;
      if (!withinWindow) continue;
      if (ageMs > maxAgeMs) continue;

      const dist = Math.abs(refEndMono - envMono);
      if (dist < bestScore) {
        bestScore = dist;
        bestEnv = env;
        bestAgeMs = Math.max(0, ageMs);
      }
    }

    if (bestEnv) {
      return {
        envelope: { ...bestEnv, context_freshness_ms: bestAgeMs },
        isFresh: true,
        ageMs: bestAgeMs,
        reason: 'matched_time_window',
      };
    }

    // Check latest envelope wall/monotonic freshness if captured outside exact lookback window
    const latest = candidates[candidates.length - 1];
    const latestMono =
      typeof latest.monotonic_ms === 'number'
        ? latest.monotonic_ms
        : typeof latest.context_freshness_ms === 'number'
        ? Math.max(0, refEndMono - latest.context_freshness_ms)
        : refEndMono;
    const fallbackAgeMs = Math.max(0, refEndMono - latestMono);
    if (fallbackAgeMs <= maxAgeMs) {
      return {
        envelope: { ...latest, context_freshness_ms: fallbackAgeMs },
        isFresh: true,
        ageMs: fallbackAgeMs,
        reason: 'latest_within_freshness_bound',
      };
    }

    return {
      envelope: null,
      isFresh: false,
      ageMs: fallbackAgeMs,
      reason: `stale_screen_rejected (${fallbackAgeMs}ms > ${maxAgeMs}ms)`,
    };
  }

  getScreenshotBuffer(screenshotId: string): Buffer | null {
    return this.frameRingBuffer.get(screenshotId)?.jpeg || null;
  }

  /**
   * Receive verified code/diagnostics directly from optional VS Code / Antigravity extension.
   */
  async receiveEditorContext(ctx: EditorBridgeContext): Promise<ScreenContextEnvelope> {
    this.latestEditorContext = {
      ...ctx,
      verified: true,
      source: 'vscode_api',
      updated_at: ctx.updated_at || new Date().toISOString(),
    };
    return this.captureAndExtract('editor_push', false);
  }

  /**
   * Start background screen monitoring loop (every 2.0s) for automatic live updates.
   */
  startMonitoring(intervalMs = 2000): void {
    this.stopMonitoring();
    this.ensureWorkerStarted();

    // Initial startup capture
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      void this.captureAndExtract('startup', true).catch((e) =>
        console.warn('[ScreenContext] Initial capture warning:', e)
      );
    }, 1200);

    this.monitorTimer = setInterval(() => {
      void this.pollForChanges();
    }, intervalMs);
  }

  stopMonitoring(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }
    for (const [id, p] of this.pendingRequests.entries()) {
      clearTimeout(p.timer);
      p.reject(new Error('ScreenContextService stopped'));
      this.pendingRequests.delete(id);
    }
    if (this.worker) {
      try {
        this.worker.kill();
      } catch {
        // ignore
      }
      this.worker = null;
      this.workerReady = false;
    }
  }

  /**
   * Lightweight poll: checks foreground window + 16x16 grid tile diff; runs OCR only when changed
   * or periodic 20s heartbeat expires.
   */
  private async pollForChanges(): Promise<void> {
    if (this.captureInFlight) return;
    try {
      const winInfo = await this.queryActiveWindow(false);
      const windowChanged =
        (winInfo.hwnd && winInfo.hwnd !== this.prevHwnd) ||
        (winInfo.title && winInfo.title !== this.prevTitle);

      const frame = await this.captureService.captureActiveDisplay(78);
      const { dirtyTiles } = this.computeTileDiff(frame.smallBgra, frame.smallWidth, frame.smallHeight);
      const timeSinceOcr = Date.now() - this.lastOcrAt;

      if (windowChanged) {
        await this.processCapturedFrame(frame, winInfo, dirtyTiles, 'window_switch', true);
      } else if (dirtyTiles >= 1) {
        await this.processCapturedFrame(frame, winInfo, dirtyTiles, 'tile_diff', true);
      } else if (timeSinceOcr > 20000) {
        await this.processCapturedFrame(frame, winInfo, 0, 'periodic', false);
      }
    } catch (err) {
      console.warn('[ScreenContext] Poll skipped:', err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Explicit or question-forced fresh screen capture & extraction.
   */
  async captureAndExtract(
    trigger: ScreenTriggerReason = 'manual_refresh',
    forceOcr = true
  ): Promise<ScreenContextEnvelope> {
    if (this.captureInFlight) {
      return this.captureInFlight;
    }

    this.captureInFlight = (async () => {
      try {
        const [winInfo, frame] = await Promise.all([
          this.queryActiveWindow(true),
          this.captureService.captureActiveDisplay(82),
        ]);
        const { dirtyTiles } = this.computeTileDiff(frame.smallBgra, frame.smallWidth, frame.smallHeight);
        return await this.processCapturedFrame(frame, winInfo, dirtyTiles, trigger, forceOcr);
      } finally {
        this.captureInFlight = null;
      }
    })();

    return this.captureInFlight;
  }

  /**
   * Public deterministic pipeline entrypoint for both live capture and automated test frames.
   */
  async extractFromFrame(
    frame: ActiveScreenFrame,
    winInfo: { hwnd: string; process_name: string; title: string; uia_text?: string },
    trigger: ScreenTriggerReason = 'manual_refresh',
    runOcr = true
  ): Promise<ScreenContextEnvelope> {
    const { dirtyTiles } =
      frame.smallWidth > 0 && frame.smallHeight > 0
        ? this.computeTileDiff(frame.smallBgra, frame.smallWidth, frame.smallHeight)
        : { dirtyTiles: 0 };
    return this.processCapturedFrame(frame, winInfo, dirtyTiles, trigger, runOcr);
  }

  private async processCapturedFrame(
    frame: ActiveScreenFrame,
    winInfo: { hwnd: string; process_name: string; title: string; uia_text?: string },
    dirtyTiles: number,
    trigger: ScreenTriggerReason,
    runOcr: boolean
  ): Promise<ScreenContextEnvelope> {
    const startMs = Date.now();
    this.sequenceId++;
    const seq = this.sequenceId;
    const screenshotId = generateOpaqueId('scr');
    const hasValidFrame = frame.width > 0 && frame.height > 0 && frame.jpegBuffer.length > 0;
    const dhash = hasValidFrame
      ? this.computeDHash(frame.smallBgra, frame.smallWidth, frame.smallHeight)
      : '0000000000000000';

    // Store in volatile RAM ring buffer (max 5 frames)
    if (hasValidFrame) {
      this.frameRingBuffer.set(screenshotId, {
        jpeg: frame.jpegBuffer,
        png: frame.pngBuffer,
        width: frame.width,
        height: frame.height,
      });
      if (this.frameRingBuffer.size > 5) {
        const oldestKey = this.frameRingBuffer.keys().next().value;
        if (oldestKey) this.frameRingBuffer.delete(oldestKey);
      }
    }

    this.prevHwnd = winInfo.hwnd || this.prevHwnd;
    this.prevTitle = winInfo.title || this.prevTitle;

    const appCategory = this.classifyApp(winInfo.process_name, winInfo.title);
    const warnings: string[] = [];
    let detectedRegions: ScreenRegion[] = this.latestEnvelope?.detected_regions || [];
    let extractionStatus: ScreenContextEnvelope['extraction_status'] = 'complete';
    let visionSummary: string | undefined;

    if (!hasValidFrame) {
      extractionStatus = 'error';
      warnings.push(
        'Desktop capture returned an empty frame (requires an active interactive Windows desktop session).'
      );
    }

    // 1. Check if verified VS Code / Antigravity context is fresh
    const editorFresh =
      this.latestEditorContext &&
      Date.now() - Date.parse(this.latestEditorContext.updated_at) < 120_000;

    if (runOcr && hasValidFrame) {
      this.lastOcrAt = Date.now();
      try {
        const prep = this.captureService.preparePngForOcr(frame.pngBuffer, frame.width, frame.height);
        const ocrRes = await this.sendWorkerCommand({
          cmd: 'ocr',
          png_base64: prep.pngBase64,
        });

        if (ocrRes?.ok && Array.isArray(ocrRes.lines)) {
          detectedRegions = this.clusterLinesToRegions(ocrRes.lines);
          if (prep.invertedDarkMode) {
            warnings.push(`Dark-mode OCR inversion applied (luma=${prep.meanLuma}).`);
          }
        } else {
          extractionStatus = 'partial_ocr';
          warnings.push(ocrRes?.error || 'WinRT OCR returned no lines.');
        }
      } catch (ocrErr: any) {
        extractionStatus = 'partial_ocr';
        warnings.push(`OCR worker error: ${ocrErr?.message || String(ocrErr)}`);
      }
    }

    // 2. Check sparse OCR or visual diagram scenario -> optional Gemini VLM crop fallback
    const totalChars = detectedRegions.reduce((acc, r) => acc + r.formatted_text.length, 0);
    if (hasValidFrame && totalChars < 40 && !editorFresh) {
      if (this.geminiApiKey && (trigger === 'question_forced' || trigger === 'manual_refresh')) {
        try {
          visionSummary = await this.runGeminiVisionFallback(frame.jpegBuffer, winInfo.title);
          if (visionSummary) {
            detectedRegions.push({
              region_id: 'reg_vision_0',
              role_hint: 'diagram_or_visual',
              bounds: { x: 0, y: 0, w: frame.width, h: frame.height },
              text_source: 'vision_crop',
              confidence: 0.85,
              formatted_text: visionSummary,
              lines: visionSummary.split('\n').map((t, idx) => ({
                text: t,
                x: 0,
                y: idx * 20,
                w: frame.width,
                h: 20,
                indent_spaces: 0,
              })),
            });
          }
        } catch (vErr: any) {
          warnings.push(
            `Vision fallback skipped: ${sanitizeSecrets(vErr?.message || String(vErr))}`
          );
        }
      } else if (!this.geminiApiKey) {
        extractionStatus = 'ocr_only_no_vlm';
        warnings.push(
          'Low OCR text density detected; diagrams/visuals need optional GEMINI_API_KEY Vision fallback.'
        );
      }
    }

    if (editorFresh) {
      extractionStatus = 'editor_verified';
    }

    const envelope: ScreenContextEnvelope = {
      schema_version: '1.0',
      session_id: this.sessionId,
      sequence_id: seq,
      captured_at: new Date(frame.timestamp).toISOString(),
      monotonic_ms: monotonicNowMs(),
      context_freshness_ms: 0,
      trigger_reason: trigger,
      active_window: {
        hwnd: winInfo.hwnd || '0x0',
        process_name: winInfo.process_name || 'unknown',
        title: winInfo.title || 'Desktop',
        app_category: appCategory,
      },
      display: {
        monitor_id: frame.displayId,
        width: frame.width,
        height: frame.height,
        scale_factor: frame.scaleFactor,
      },
      screenshot: {
        screenshot_id: screenshotId,
        thumbnail_data_url: frame.thumbnailDataUrl,
        frame_endpoint: `/api/screen-frame/${screenshotId}`,
        width: frame.width,
        height: frame.height,
        dirty_tiles_count: dirtyTiles,
        dhash,
      },
      editor_context: editorFresh ? this.latestEditorContext! : undefined,
      uia_text: winInfo.uia_text ? winInfo.uia_text.slice(0, 2000) : undefined,
      detected_regions: detectedRegions,
      vision_summary: visionSummary,
      extraction_status: extractionStatus,
      processing_time_ms: Date.now() - startMs,
      warnings,
    };

    this.latestEnvelope = envelope;
    this.envelopeHistory.push(envelope);
    if (this.envelopeHistory.length > 12) {
      this.envelopeHistory = this.envelopeHistory.slice(-12);
    }
    this.onContextUpdated?.(envelope);
    return envelope;
  }

  // =====================================================================
  // Spatial Region Clustering & Python Indentation Reconstruction
  // =====================================================================

  public clusterLinesToRegions(rawLines: WorkerOcrLine[]): ScreenRegion[] {
    if (!rawLines || rawLines.length === 0) return [];

    // 1. Sort top-to-bottom, left-to-right and merge fragments on the same visual line
    const sorted = [...rawLines].sort((a, b) => (Math.abs(a.y - b.y) < 10 ? a.x - b.x : a.y - b.y));
    const mergedLines: Array<ScreenRegionLine & { lineHeight: number }> = [];

    for (const line of sorted) {
      const last = mergedLines[mergedLines.length - 1];
      const sameBaseline =
        last && Math.abs(line.y - last.y) <= Math.max(8, last.h * 0.55);

      if (sameBaseline && last && line.x > last.x + last.w - 4) {
        // If previous token looks like a standalone line number (1..4 digits) separated from code, strip gutter
        const estCharW = Math.max(6, last.w / Math.max(1, last.text.length));
        const gap = line.x - (last.x + last.w);
        if (/^\d{1,4}$/.test(last.text.trim()) && gap >= 14 && gap < 160) {
          last.text = line.text;
          last.x = line.x;
          last.w = line.w;
          last.h = Math.max(last.h, line.h);
          continue;
        }

        const bigGap = gap > estCharW * 2.5 && gap < estCharW * 12;

        // Only merge fragments that belong to the same column (< 160px apart)
        if (gap < 160) {
          last.text = `${last.text}${bigGap ? '  ' : ' '}${line.text}`;
          last.w = line.x + line.w - last.x;
          last.h = Math.max(last.h, line.h);
          if (bigGap) last.has_operator_gap = true;
          continue;
        }
      }

      mergedLines.push({
        text: line.text,
        x: line.x,
        y: line.y,
        w: line.w,
        h: line.h,
        indent_spaces: 0,
        lineHeight: line.h || 16,
      });
    }

    // 2. Dynamically cluster lines into columns/vertical blocks without hardcoding screen halves
    const regionsRaw: Array<{ lines: typeof mergedLines; minX: number; maxX: number; minY: number; maxY: number }> = [];

    for (const ln of mergedLines) {
      // Find a compatible region whose X range overlaps or starts nearby and Y gap is modest
      let target = regionsRaw.find((reg) => {
        const horizOverlap = ln.x <= reg.maxX + 80 && ln.x + ln.w >= reg.minX - 80;
        const closeLeftMargin = Math.abs(ln.x - reg.minX) < 160;
        const closeVertical = ln.y - reg.maxY < 75;
        return (horizOverlap || closeLeftMargin) && closeVertical;
      });

      if (!target) {
        target = {
          lines: [],
          minX: ln.x,
          maxX: ln.x + ln.w,
          minY: ln.y,
          maxY: ln.y + ln.h,
        };
        regionsRaw.push(target);
      }

      target.lines.push(ln);
      target.minX = Math.min(target.minX, ln.x);
      target.maxX = Math.max(target.maxX, ln.x + ln.w);
      target.minY = Math.min(target.minY, ln.y);
      target.maxY = Math.max(target.maxY, ln.y + ln.h);
    }

    // 3. Reconstruct relative indentation & classify each region's role dynamically
    return regionsRaw
      .filter((r) => r.lines.length > 0)
      .slice(0, 12)
      .map((r, idx) => {
        // Estimate monospace character width from median line ratio
        const charWidths = r.lines
          .filter((l) => l.text.length >= 4 && l.w > 10)
          .map((l) => l.w / l.text.length)
          .sort((a, b) => a - b);
        const charW = charWidths.length > 0 ? Math.max(5, charWidths[Math.floor(charWidths.length / 2)]) : 8.5;

        const formattedLines: string[] = [];
        const cleanLines: ScreenRegionLine[] = r.lines.map((l) => {
          const offsetPx = Math.max(0, l.x - r.minX);
          const indentSpaces = Math.min(32, Math.round(offsetPx / charW));
          const pad = ' '.repeat(indentSpaces);
          formattedLines.push(`${pad}${l.text}`);
          return {
            text: l.text,
            x: l.x,
            y: l.y,
            w: l.w,
            h: l.h,
            indent_spaces: indentSpaces,
            has_operator_gap: l.has_operator_gap,
          };
        });

        const formattedText = formattedLines.join('\n');
        const roleHint = this.classifyRegionRole(formattedText, r.minY, r.maxY);

        return {
          region_id: `reg_${idx + 1}`,
          role_hint: roleHint,
          bounds: {
            x: Math.round(r.minX),
            y: Math.round(r.minY),
            w: Math.round(r.maxX - r.minX),
            h: Math.round(r.maxY - r.minY),
          },
          text_source: 'winrt_ocr' as const,
          confidence: 0.88,
          formatted_text: formattedText,
          lines: cleanLines,
        };
      });
  }

  public classifyRegionRole(
    text: string,
    minY: number,
    _maxY: number
  ): ScreenRegion['role_hint'] {
    const lower = text.toLowerCase();
    if (
      /(traceback|syntaxerror|typeerror|referenceerror|exception|error:|failed|exit code|stderr)/i.test(
        lower
      ) ||
      (minY > 650 && /(test|pass|fail|line \d+)/i.test(lower))
    ) {
      return 'terminal_error';
    }
    const strongCodeSyntax =
      /(?:^|\n)\s*(?:def\s+\w+|class\s+\w+|function\s+\w+|const\s+\w+|let\s+\w+|import\s+\w+|from\s+\S+\s+import|#include|public\s+static|if\s+[^:]+:|for\s+.+\s+in\s+)|=>|\{\s*$/m.test(
        text
      );
    if (strongCodeSyntax) {
      return 'code_editor';
    }
    if (/(example \d|constraints:|input:|output:|given an array|return indices|return the)/i.test(lower)) {
      return 'problem_statement';
    }
    if (/(?:^|\n)\s*return\b/m.test(text)) {
      return 'code_editor';
    }
    return 'general';
  }

  public classifyApp(
    proc: string,
    title: string
  ): ScreenContextEnvelope['active_window']['app_category'] {
    const p = (proc || '').toLowerCase();
    const t = (title || '').toLowerCase();

    if (/code|antigravity|cursor|pycharm|idea|devenv|sublime/.test(p) || /visual studio|antigravity/.test(t)) {
      return 'ide';
    }
    if (/windowsterminal|powershell|cmd|pwsh|wt/.test(p)) {
      return 'terminal';
    }
    if (/zoom|teams|meet|discord/.test(p) || /zoom meeting|google meet|microsoft teams/.test(t)) {
      return 'meeting';
    }
    if (/leetcode|hackerrank|codesignal|coderpad|neetcode|codeforces|github/.test(t)) {
      return 'browser_coding';
    }
    if (/docs|notion|acrobat|pdf|word/.test(t) || /winword|msedge|chrome|firefox/.test(p)) {
      return 'docs';
    }
    return 'other';
  }

  // =====================================================================
  // Multi-Signal Tile Diff (16x16 grid = 256 tiles) + 64-bit dHash
  // =====================================================================

  public computeTileDiff(
    bgra: Buffer,
    width: number,
    height: number
  ): { dirtyTiles: number } {
    if (width <= 0 || height <= 0 || bgra.length < width * height * 4) {
      return { dirtyTiles: 0 };
    }

    const cols = 16;
    const rows = 16;
    const tileW = Math.floor(width / cols);
    const tileH = Math.floor(height / rows);
    const luma = new Float32Array(cols * rows);
    const edge = new Float32Array(cols * rows);
    const grayPixels = new Uint8Array(width * height);
    const hasPrevGray =
      this.prevTiles &&
      this.prevTiles.width === width &&
      this.prevTiles.height === height &&
      this.prevTiles.grayPixels.length === grayPixels.length;
    const prevGray = hasPrevGray ? this.prevTiles!.grayPixels : null;

    let dirtyTiles = 0;
    for (let ty = 0; ty < rows; ty++) {
      for (let tx = 0; tx < cols; tx++) {
        let lSum = 0;
        let eSum = 0;
        let count = 0;
        let pixelHits = 0;
        const startX = tx * tileW;
        const startY = ty * tileH;

        for (let y = startY; y < startY + tileH; y++) {
          let prevL = -1;
          for (let x = startX; x < startX + tileW; x++) {
            const pIdx = y * width + x;
            const idx = pIdx * 4;
            const lum = Math.round(
              0.299 * bgra[idx + 2] + 0.587 * bgra[idx + 1] + 0.114 * bgra[idx]
            );
            grayPixels[pIdx] = lum;
            if (prevGray && Math.abs(lum - prevGray[pIdx]) > 16) {
              pixelHits++;
            }
            lSum += lum;
            if (prevL >= 0) eSum += Math.abs(lum - prevL);
            prevL = lum;
            count++;
          }
        }
        const tIdx = ty * cols + tx;
        luma[tIdx] = count > 0 ? lSum / count : 0;
        edge[tIdx] = count > 0 ? eSum / count : 0;

        if (!this.prevTiles) {
          dirtyTiles++;
        } else {
          const dl = Math.abs(luma[tIdx] - this.prevTiles.luma[tIdx]);
          const de = Math.abs(edge[tIdx] - this.prevTiles.edge[tIdx]);
          if (dl > 3.5 || de > 2.0 || pixelHits >= 2) {
            dirtyTiles++;
          }
        }
      }
    }

    this.prevTiles = { luma, edge, grayPixels, width, height };
    return { dirtyTiles };
  }

  public computeDHash(bgra: Buffer, width: number, height: number): string {
    const gridW = 9;
    const gridH = 8;
    const stepX = Math.floor(width / gridW);
    const stepY = Math.floor(height / gridH);
    const vals: number[] = [];

    for (let y = 0; y < gridH; y++) {
      for (let x = 0; x < gridW; x++) {
        const px = Math.min(width - 1, x * stepX + Math.floor(stepX / 2));
        const py = Math.min(height - 1, y * stepY + Math.floor(stepY / 2));
        const idx = (py * width + px) * 4;
        const lum =
          idx + 2 < bgra.length
            ? 0.299 * bgra[idx + 2] + 0.587 * bgra[idx + 1] + 0.114 * bgra[idx]
            : 0;
        vals.push(lum);
      }
    }

    let bits = BigInt(0);
    let bitPos = BigInt(0);
    for (let y = 0; y < gridH; y++) {
      for (let x = 0; x < gridW - 1; x++) {
        if (vals[y * gridW + x] > vals[y * gridW + x + 1]) {
          bits |= BigInt(1) << bitPos;
        }
        bitPos++;
      }
    }
    return bits.toString(16).padStart(16, '0');
  }

  // =====================================================================
  // Optional Gemini 2.5 Flash Vision Crop Fallback
  // =====================================================================

  private async runGeminiVisionFallback(jpegBuffer: Buffer, windowTitle: string): Promise<string> {
    if (!this.geminiApiKey) return '';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(
      this.geminiApiKey
    )}`;
    const body = {
      contents: [
        {
          parts: [
            {
              text: `Analyze this laptop screen ("${windowTitle}"). Extract any diagram, flowchart, math equation, tree/graph, or coding problem accurately in concise structured plain text.`,
            },
            {
              inline_data: {
                mime_type: 'image/jpeg',
                data: jpegBuffer.toString('base64'),
              },
            },
          ],
        },
      ],
      generationConfig: { maxOutputTokens: 400, temperature: 0.1 },
    };

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`Gemini Vision HTTP ${res.status}`);
    }
    const data = (await res.json()) as any;
    return data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || '';
  }

  // =====================================================================
  // Persistent PowerShell WinRT / UIA Worker Lifecycle
  // =====================================================================

  private resolveWorkerScriptPath(): string {
    const candidates = [
      path.join(process.cwd(), 'tools', 'win-screen-worker.ps1'),
      path.join(__dirname, '../../../tools/win-screen-worker.ps1'),
      path.join(__dirname, '../../../../tools/win-screen-worker.ps1'),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return candidates[0];
  }

  private ensureWorkerStarted(): void {
    if (this.worker && !this.worker.killed) return;
    if (process.platform !== 'win32') return;

    const scriptPath = this.resolveWorkerScriptPath();
    if (!fs.existsSync(scriptPath)) {
      console.warn(`[ScreenContext] Worker script missing at ${scriptPath}`);
      return;
    }

    this.workerReady = false;
    this.workerLineBuffer = '';
    this.worker = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
      { stdio: ['pipe', 'pipe', 'pipe'] }
    );

    this.worker.stdout.setEncoding('utf8');
    this.worker.stdout.on('data', (chunk: string) => {
      this.workerLineBuffer += chunk;
      const lines = this.workerLineBuffer.split(/\r?\n/);
      this.workerLineBuffer = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed);
          if (msg.ready) {
            this.workerReady = true;
            console.log(`[ScreenContext] Native WinRT/UIA worker ready (lang: ${msg.ocrLang || 'none'})`);
            continue;
          }
          if (msg.id && this.pendingRequests.has(msg.id)) {
            const p = this.pendingRequests.get(msg.id)!;
            clearTimeout(p.timer);
            this.pendingRequests.delete(msg.id);
            p.resolve(msg);
          }
        } catch {
          // ignore non-JSON line
        }
      }
    });

    this.worker.stderr.setEncoding('utf8');
    this.worker.stderr.on('data', (errText: string) => {
      const clean = errText.trim();
      if (clean) console.warn('[WinScreenWorker stderr]', clean.slice(0, 300));
    });

    this.worker.on('exit', () => {
      this.workerReady = false;
      this.worker = null;
      for (const [id, p] of this.pendingRequests.entries()) {
        clearTimeout(p.timer);
        p.reject(new Error('WinScreenWorker exited unexpectedly'));
        this.pendingRequests.delete(id);
      }
    });
  }

  private async queryActiveWindow(
    includeUia: boolean
  ): Promise<{ hwnd: string; process_name: string; title: string; uia_text?: string }> {
    try {
      const res = await this.sendWorkerCommand({
        cmd: 'active_window',
        include_uia: includeUia,
      });
      if (res?.ok) return res;
    } catch {
      // Fallback safely if worker warming up
    }
    return { hwnd: '0x0', process_name: 'unknown', title: 'Windows Desktop' };
  }

  private sendWorkerCommand(payload: Record<string, any>, timeoutMs = 8000): Promise<any> {
    this.ensureWorkerStarted();
    if (!this.worker || !this.worker.stdin.writable) {
      return Promise.reject(new Error('WinScreenWorker not available'));
    }

    const id = `req_${++this.reqCounter}`;
    const line = JSON.stringify({ ...payload, id }) + '\n';

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`WinScreenWorker command "${payload.cmd}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingRequests.set(id, { resolve, reject, timer });
      this.worker!.stdin.write(line, 'utf8');
    });
  }
}
