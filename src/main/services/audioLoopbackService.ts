/**
 * InterviewPilot — Windows WASAPI System Audio Loopback Supervisor
 *
 * Manages `tools/wasapi_loopback.py` to capture system output audio (Channel A — Interviewer),
 * working cleanly even when the candidate wears headphones during Zoom/Teams/ChatGPT calls.
 *
 * Strictly forbids silent microphone fallback: if no WASAPI loopback endpoint is active,
 * reports `backend: 'unavailable'` and attempts bounded recovery without ever masquerading
 * microphone audio as Channel A.
 */

import { ChildProcessWithoutNullStreams, execFile, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import type { AudioLoopbackStatus } from '../../shared/types';
import { alignSubprocessMonotonicMs, monotonicNowMs } from '../../shared/monotonicClock';

export interface LoopbackDeviceInfo {
  index: number;
  name: string;
  isLoopback: boolean;
  channels: number;
  sampleRate: number;
}

export interface LoopbackStartOptions {
  deviceIndex?: number | null;
  timeoutMs?: number;
  simulateUnavailable?: boolean;
  rmsThreshold?: number;
  minSpeechSec?: number;
  silenceHangoverSec?: number;
  maxSegmentSec?: number;
  overlapSec?: number;
  autoRecover?: boolean;
}

export interface LoopbackSegmentMeta {
  durationMs: number;
  channel: string;
  segmentSeq?: number;
  endReason?: 'silence' | 'max_duration' | 'device_change' | 'shutdown';
  capturedStartMs?: number;
  capturedEndMs?: number;
  monotonicStartMs: number;
  monotonicEndMs: number;
  rmsPeak?: number;
  deviceName?: string;
  droppedFrames?: number;
}

export class AudioLoopbackService {
  private pythonPath = 'python';
  private proc: ChildProcessWithoutNullStreams | null = null;
  private lineBuffer = '';
  private userStopped = true;
  private startOptions: LoopbackStartOptions = {};
  private reconnectTimer: NodeJS.Timeout | null = null;
  private consecutiveFailures = 0;
  private readonly maxConsecutiveRecoveries = 6;
  private monoOffsetMs = 0;
  private lastMonotonicEndMs = 0;

  private status: AudioLoopbackStatus = {
    active: false,
    backend: 'unavailable',
    deviceName: '',
    deviceIndex: null,
    channel: 'interviewer_loopback',
    segmentsCaptured: 0,
    droppedFrames: 0,
    reconnecting: false,
    restartCount: 0,
    echoMitigationMode: 'webrtc_aec_and_textual_ref',
  };

  public onLevel?: (rms: number) => void;
  public onVadState?: (state: 'speech' | 'silence', monotonicMs?: number) => void;
  public onStatusChanged?: (status: AudioLoopbackStatus) => void;
  public onSpeechSegment?: (wavBuffer: Buffer, meta: LoopbackSegmentMeta) => void;

  configure(pythonPath?: string): void {
    if (pythonPath && pythonPath.trim()) {
      this.pythonPath = pythonPath.trim();
    }
  }

  getStatus(): AudioLoopbackStatus {
    return { ...this.status };
  }

  private emitStatus(): void {
    this.onStatusChanged?.(this.getStatus());
  }

  private resolveScriptPath(): string {
    const candidates = [
      path.join(process.cwd(), 'tools', 'wasapi_loopback.py'),
      path.join(__dirname, '../../../tools/wasapi_loopback.py'),
      path.join(__dirname, '../../../../tools/wasapi_loopback.py'),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return candidates[0];
  }

  async listDevices(): Promise<{
    ok: boolean;
    backend: AudioLoopbackStatus['backend'];
    defaultLoopbackIndex?: number | null;
    defaultLoopbackName?: string;
    devices: LoopbackDeviceInfo[];
    loopbackDevices?: LoopbackDeviceInfo[];
    error?: string;
  }> {
    const scriptPath = this.resolveScriptPath();
    if (!fs.existsSync(scriptPath)) {
      return {
        ok: false,
        backend: 'unavailable',
        devices: [],
        loopbackDevices: [],
        error: `Missing script: ${scriptPath}`,
      };
    }

    return new Promise((resolve) => {
      execFile(
        this.pythonPath,
        ['-u', scriptPath, '--list-devices'],
        { timeout: 20000 },
        (err, stdout) => {
          if (err && !stdout) {
            resolve({
              ok: false,
              backend: 'unavailable',
              devices: [],
              loopbackDevices: [],
              error: err.message,
            });
            return;
          }
          try {
            const line = stdout.trim().split(/\r?\n/).pop() || '{}';
            const parsed = JSON.parse(line);
            this.status.backend = parsed.backend || 'unavailable';
            if (parsed.defaultLoopbackName) {
              this.status.deviceName = parsed.defaultLoopbackName;
              this.status.deviceIndex = parsed.defaultLoopbackIndex ?? null;
            }
            resolve(parsed);
          } catch (parseErr: any) {
            resolve({
              ok: false,
              backend: 'unavailable',
              devices: [],
              loopbackDevices: [],
              error: parseErr?.message || 'Failed to parse loopback device list',
            });
          }
        }
      );
    });
  }

  async start(
    deviceIndexOrOptions?: number | null | LoopbackStartOptions,
    timeoutMsArg = 15000
  ): Promise<AudioLoopbackStatus> {
    const opts: LoopbackStartOptions =
      typeof deviceIndexOrOptions === 'object' && deviceIndexOrOptions !== null
        ? deviceIndexOrOptions
        : { deviceIndex: deviceIndexOrOptions, timeoutMs: timeoutMsArg };

    const timeoutMs = opts.timeoutMs ?? 15000;

    if (this.proc && this.status.active) {
      return this.getStatus();
    }

    await this.stopInternal(false);
    this.userStopped = false;
    this.startOptions = { ...opts, autoRecover: opts.autoRecover !== false && !opts.simulateUnavailable };

    return this.spawnCaptureProcess(this.startOptions, timeoutMs);
  }

  private spawnCaptureProcess(opts: LoopbackStartOptions, timeoutMs = 15000): Promise<AudioLoopbackStatus> {
    const scriptPath = this.resolveScriptPath();
    if (!fs.existsSync(scriptPath)) {
      this.status = {
        ...this.status,
        active: false,
        backend: 'unavailable',
        deviceName: '',
        reconnecting: false,
        lastError: `Missing script: ${scriptPath}`,
      };
      this.emitStatus();
      return Promise.resolve(this.getStatus());
    }

    const args = ['-u', scriptPath, '--capture'];
    if (typeof opts.deviceIndex === 'number' && Number.isFinite(opts.deviceIndex)) {
      args.push('--device', String(opts.deviceIndex));
    }
    if (typeof opts.rmsThreshold === 'number') {
      args.push('--rms-threshold', String(opts.rmsThreshold));
    }
    if (typeof opts.minSpeechSec === 'number') {
      args.push('--min-speech-sec', String(opts.minSpeechSec));
    }
    if (typeof opts.silenceHangoverSec === 'number') {
      args.push('--silence-hangover', String(opts.silenceHangoverSec));
    }
    if (typeof opts.maxSegmentSec === 'number') {
      args.push('--max-segment-sec', String(opts.maxSegmentSec));
    }
    if (typeof opts.overlapSec === 'number') {
      args.push('--overlap-sec', String(opts.overlapSec));
    }
    if (opts.simulateUnavailable) {
      args.push('--simulate-unavailable');
    }

    return new Promise((resolve) => {
      let settled = false;
      const done = (st: AudioLoopbackStatus) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(st);
      };

      const timer = setTimeout(() => {
        this.status.lastError = `Loopback startup timed out after ${timeoutMs}ms`;
        this.emitStatus();
        done(this.getStatus());
      }, timeoutMs);

      this.lineBuffer = '';
      const child = spawn(this.pythonPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      this.proc = child;

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        this.lineBuffer += chunk;
        const lines = this.lineBuffer.split(/\r?\n/);
        this.lineBuffer = lines.pop() || '';

        for (const raw of lines) {
          const trimmed = raw.trim();
          if (!trimmed) continue;
          try {
            const msg = JSON.parse(trimmed);
            if (msg.type === 'ready') {
              const subReadyMono = Number(msg.readyMonotonicMs);
              const nodeMono = monotonicNowMs();
              if (Number.isFinite(subReadyMono)) {
                // Guarantee aligned monotonic timestamps do not jump backwards across restarts
                const candidateOffset = nodeMono - subReadyMono;
                this.monoOffsetMs = Math.max(candidateOffset, this.lastMonotonicEndMs - subReadyMono);
              }
              this.consecutiveFailures = 0;
              this.status = {
                ...this.status,
                active: true,
                reconnecting: false,
                backend: msg.backend === 'wasapi_loopback' ? 'wasapi_loopback' : 'unavailable',
                deviceName: msg.deviceName || 'Windows Default Loopback',
                deviceIndex: typeof msg.deviceIndex === 'number' ? msg.deviceIndex : null,
                channel: 'interviewer_loopback',
                lastError: undefined,
              };
              console.log(
                `[AudioLoopback] Active (${this.status.backend}): ${this.status.deviceName}`
              );
              this.emitStatus();
              done(this.getStatus());
            } else if (msg.type === 'device_changed') {
              console.warn(
                `[AudioLoopback] Device switch detected: "${msg.previousDevice}" -> "${msg.newDevice || 'default'}" (${msg.reason})`
              );
              this.status.reconnecting = true;
              this.status.restartCount = (this.status.restartCount || 0) + 1;
              this.emitStatus();
            } else if (msg.type === 'level') {
              this.onLevel?.(Number(msg.rms) || 0);
              if (msg.vad === 'speech' || msg.vad === 'silence') {
                const subMono = Number(msg.monotonicMs);
                const alignedMono = Number.isFinite(subMono)
                  ? alignSubprocessMonotonicMs(subMono, this.monoOffsetMs)
                  : monotonicNowMs();
                this.onVadState?.(msg.vad, alignedMono);
              }
            } else if (msg.type === 'segment' && msg.wav_base64) {
              const wavBuffer = Buffer.from(msg.wav_base64, 'base64');
              const durMs = Number(msg.duration_ms) || 0;
              const subStart = Number(msg.monotonicStartMs);
              const subEnd = Number(msg.monotonicEndMs);
              const fallbackMonoEnd = Math.max(monotonicNowMs(), this.lastMonotonicEndMs);
              const alignedStart = Number.isFinite(subStart)
                ? Math.max(this.lastMonotonicEndMs, alignSubprocessMonotonicMs(subStart, this.monoOffsetMs))
                : Math.max(0, fallbackMonoEnd - durMs);
              const alignedEnd = Number.isFinite(subEnd)
                ? Math.max(alignedStart + 1, alignSubprocessMonotonicMs(subEnd, this.monoOffsetMs))
                : Math.max(alignedStart + 1, fallbackMonoEnd);
              this.lastMonotonicEndMs = alignedEnd;

              this.status.segmentsCaptured++;
              if (typeof msg.droppedFrames === 'number') {
                this.status.droppedFrames = msg.droppedFrames;
              }
              this.onSpeechSegment?.(wavBuffer, {
                durationMs: durMs,
                channel: 'interviewer_loopback',
                segmentSeq: typeof msg.segmentSeq === 'number' ? msg.segmentSeq : this.status.segmentsCaptured,
                endReason: msg.endReason,
                capturedStartMs: Number(msg.capturedStartMs) || Date.now() - durMs,
                capturedEndMs: Number(msg.capturedEndMs) || Date.now(),
                monotonicStartMs: alignedStart,
                monotonicEndMs: alignedEnd,
                rmsPeak: typeof msg.rmsPeak === 'number' ? msg.rmsPeak : undefined,
                deviceName: msg.deviceName || this.status.deviceName,
                droppedFrames: typeof msg.droppedFrames === 'number' ? msg.droppedFrames : 0,
              });
            } else if (msg.type === 'error') {
              this.status = {
                ...this.status,
                active: false,
                backend: 'unavailable',
                deviceName: '',
                channel: 'interviewer_loopback',
                lastError: msg.error || 'WASAPI loopback unavailable',
              };
              this.emitStatus();
              done(this.getStatus());
            }
          } catch {
            // ignore non-JSON line
          }
        }
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (txt: string) => {
        const clean = txt.trim();
        if (clean) {
          this.status.lastError = clean.slice(0, 220);
        }
      });

      child.on('exit', (code) => {
        if (this.proc === child) {
          this.proc = null;
        }
        const wasActive = this.status.active;
        this.status.active = false;
        this.emitStatus();
        done(this.getStatus());

        if (!this.userStopped && this.startOptions.autoRecover && code !== 0) {
          this.scheduleRecovery(wasActive);
        } else if (!this.userStopped && this.startOptions.autoRecover && wasActive) {
          this.scheduleRecovery(true);
        }
      });
    });
  }

  private scheduleRecovery(resetFailureCount: boolean): void {
    if (this.userStopped || this.reconnectTimer) return;
    if (resetFailureCount) {
      this.consecutiveFailures = 0;
    }
    this.consecutiveFailures++;
    if (this.consecutiveFailures > this.maxConsecutiveRecoveries) {
      this.status.reconnecting = false;
      this.status.lastError =
        this.status.lastError || 'WASAPI loopback stopped after max recovery attempts.';
      this.emitStatus();
      return;
    }

    const delayMs = Math.min(8000, 1000 * Math.pow(2, this.consecutiveFailures - 1));
    this.status.reconnecting = true;
    this.status.restartCount = (this.status.restartCount || 0) + 1;
    this.emitStatus();
    console.warn(
      `[AudioLoopback] Unexpected exit — recovery attempt #${this.consecutiveFailures} in ${delayMs}ms...`
    );

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.userStopped) return;
      void this.spawnCaptureProcess(this.startOptions, 15000);
    }, delayMs);
  }

  private async stopInternal(markUserStopped: boolean): Promise<AudioLoopbackStatus> {
    if (markUserStopped) {
      this.userStopped = true;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const child = this.proc;
    this.proc = null;
    this.status.active = false;
    this.status.reconnecting = false;

    if (!child) {
      this.emitStatus();
      return this.getStatus();
    }

    await new Promise<void>((resolve) => {
      let resolved = false;
      const finish = () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(killTimer);
        resolve();
      };
      child.once('exit', finish);
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish();
      }, 1500);
      try {
        child.kill('SIGTERM');
      } catch {
        finish();
      }
    });

    this.emitStatus();
    return this.getStatus();
  }

  async stop(): Promise<AudioLoopbackStatus> {
    return this.stopInternal(true);
  }
}
