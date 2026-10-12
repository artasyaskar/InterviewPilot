/**
 * InterviewPilot — Persistent 100% Free Local Whisper Service (`faster-whisper`)
 *
 * Wraps `tools/local_whisper_worker.py` over stdin/stdout JSON-lines so local CPU INT8
 * transcription can warm once and transcribe WAV or WebM audio at zero cost with zero
 * cloud dependency when offline, throttled, or explicitly switched to Local Free ASR.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import fs from 'fs';
import path from 'path';
import type { TranscriptionResult } from '../../shared/types';
import { normalizeTechnicalTranscript } from './transcriptionService';

interface PendingWorkerRequest {
  resolve: (data: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class LocalWhisperService {
  private pythonPath = 'python';
  private modelName = 'tiny.en';
  private computeType = 'int8';
  private cpuThreads = 4;
  private workerPath: string;
  private child: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private stdoutBuffer = '';
  private reqCounter = 0;
  private pending = new Map<string, PendingWorkerRequest>();
  private queue: Promise<any> = Promise.resolve();
  private loaded = false;
  private warmupPromise: Promise<{ ok: boolean; loaded: boolean; loadMs?: number; model: string }> | null = null;
  private lastError?: string;
  private disposed = false;

  constructor(options?: {
    pythonPath?: string;
    modelName?: string;
    workerPath?: string;
    cpuThreads?: number;
  }) {
    if (options?.pythonPath) this.pythonPath = options.pythonPath;
    if (options?.modelName) this.modelName = options.modelName;
    if (typeof options?.cpuThreads === 'number' && options.cpuThreads > 0) {
      this.cpuThreads = options.cpuThreads;
    }
    this.workerPath = options?.workerPath || this.resolveWorkerPath();
  }

  private resolveWorkerPath(): string {
    const candidates = [
      path.join(process.cwd(), 'tools', 'local_whisper_worker.py'),
      path.join(__dirname, '../../../tools/local_whisper_worker.py'),
      path.join(__dirname, '../../tools/local_whisper_worker.py'),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
    return candidates[0];
  }

  configure(options: { pythonPath?: string; modelName?: string }): void {
    const nextPy = options.pythonPath?.trim();
    const nextModel = options.modelName?.trim();
    const changed =
      (nextPy && nextPy !== this.pythonPath) || (nextModel && nextModel !== this.modelName);

    if (nextPy) this.pythonPath = nextPy;
    if (nextModel) this.modelName = nextModel;

    if (changed && this.child) {
      this.stopWorker();
    }
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  getStatus(): { running: boolean; loaded: boolean; model: string; lastError?: string } {
    return {
      running: Boolean(this.child && !this.child.killed),
      loaded: this.loaded,
      model: this.modelName,
      lastError: this.lastError,
    };
  }

  private rejectAllPending(reason: string): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private stopWorker(): void {
    this.loaded = false;
    this.startPromise = null;
    if (this.child) {
      const proc = this.child;
      this.child = null;
      try {
        proc.stdin.write(JSON.stringify({ id: 'shutdown', cmd: 'shutdown' }) + '\n');
      } catch {
        // ignore pipe write errors
      }
      try {
        proc.kill();
      } catch {
        // ignore kill errors
      }
    }
    this.rejectAllPending('Local Whisper worker stopped');
  }

  async start(): Promise<void> {
    if (this.disposed) {
      throw new Error('LocalWhisperService has been disposed.');
    }
    if (this.child && !this.child.killed) {
      return;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    if (!fs.existsSync(this.workerPath)) {
      throw new Error(`Local Whisper worker script not found at ${this.workerPath}`);
    }

    this.startPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      this.stdoutBuffer = '';

      const proc = spawn(
        this.pythonPath,
        [
          '-u',
          this.workerPath,
          '--model',
          this.modelName,
          '--compute-type',
          this.computeType,
          '--cpu-threads',
          String(this.cpuThreads),
        ],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        }
      );

      this.child = proc;

      const startupTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.lastError = 'Local Whisper worker startup timed out';
          this.stopWorker();
          reject(new Error(this.lastError));
        }
      }, 12_000);

      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk: string) => {
        this.stdoutBuffer += chunk;
        const lines = this.stdoutBuffer.split(/\r?\n/);
        this.stdoutBuffer = lines.pop() || '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.type === 'ready') {
              this.loaded = Boolean(msg.loaded);
              this.lastError = undefined;
              if (!settled) {
                settled = true;
                clearTimeout(startupTimer);
                resolve();
              }
              continue;
            }
            if (msg.type === 'error' && !msg.id) {
              this.lastError = String(msg.error || 'Worker initialization error');
              if (!settled) {
                settled = true;
                clearTimeout(startupTimer);
                reject(new Error(this.lastError));
              }
              continue;
            }
            const reqId = msg.id ? String(msg.id) : '';
            if (reqId && this.pending.has(reqId)) {
              const entry = this.pending.get(reqId)!;
              this.pending.delete(reqId);
              clearTimeout(entry.timer);
              if (msg.ok) {
                entry.resolve(msg);
              } else {
                entry.reject(new Error(String(msg.error || 'Local Whisper worker failed')));
              }
            }
          } catch {
            // ignore partial/non-json lines
          }
        }
      });

      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk: string) => {
        const trimmed = chunk.trim();
        if (trimmed && !trimmed.includes('UserWarning')) {
          this.lastError = trimmed.slice(-240);
        }
      });

      proc.on('error', (err) => {
        this.lastError = err.message;
        if (!settled) {
          settled = true;
          clearTimeout(startupTimer);
          reject(err);
        }
        this.rejectAllPending(`Local Whisper process error: ${err.message}`);
        if (this.child === proc) this.child = null;
        this.startPromise = null;
      });

      proc.on('exit', (code) => {
        this.loaded = false;
        if (!settled) {
          settled = true;
          clearTimeout(startupTimer);
          reject(new Error(this.lastError || `Local Whisper worker exited early (${code})`));
        }
        this.rejectAllPending(`Local Whisper worker exited (${code})`);
        if (this.child === proc) this.child = null;
        this.startPromise = null;
      });
    });

    return this.startPromise;
  }

  private async sendCommand(payload: Record<string, any>, timeoutMs: number): Promise<any> {
    const exec = async () => {
      await this.start();
      if (!this.child) {
        throw new Error('Local Whisper worker is unavailable');
      }
      const id = `lw_${++this.reqCounter}`;
      return new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`Local Whisper command '${payload.cmd}' timed out (${timeoutMs}ms)`));
        }, timeoutMs);

        this.pending.set(id, { resolve, reject, timer });
        try {
          this.child!.stdin.write(JSON.stringify({ id, ...payload }) + '\n');
        } catch (err: any) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new Error(`Failed writing to Local Whisper stdin: ${err?.message || err}`));
        }
      });
    };

    const next = this.queue.then(exec, exec);
    this.queue = next.catch(() => undefined);
    return next;
  }

  async ping(timeoutMs = 5_000): Promise<{ ok: boolean; pong: boolean; loaded: boolean; model: string }> {
    return this.sendCommand({ cmd: 'ping' }, timeoutMs);
  }

  async warmup(timeoutMs = 60_000): Promise<{ ok: boolean; loaded: boolean; loadMs?: number; model: string }> {
    if (this.loaded) {
      return { ok: true, loaded: true, loadMs: 0, model: this.modelName };
    }
    if (this.warmupPromise) {
      return this.warmupPromise;
    }
    this.warmupPromise = this.sendCommand({ cmd: 'warmup' }, timeoutMs)
      .then((res) => {
        this.loaded = Boolean(res?.loaded);
        return res;
      })
      .finally(() => {
        this.warmupPromise = null;
      });
    return this.warmupPromise;
  }

  async transcribe(
    audioBuffer: Buffer,
    options?: {
      languageMode?: 'en' | 'auto';
      prompt?: string;
      timeoutMs?: number;
    }
  ): Promise<TranscriptionResult & { modelUsed: string }> {
    const isWav =
      audioBuffer.length >= 12 &&
      audioBuffer.slice(0, 4).toString('ascii') === 'RIFF' &&
      audioBuffer.slice(8, 12).toString('ascii') === 'WAVE';
    const timeoutMs = options?.timeoutMs ?? (this.loaded ? 12_000 : 60_000);

    let res: any;
    try {
      res = await this.sendCommand(
        {
          cmd: 'transcribe',
          audio_base64: audioBuffer.toString('base64'),
          format: isWav ? 'wav' : 'webm',
          language: options?.languageMode || 'en',
          prompt: options?.prompt || '',
        },
        timeoutMs
      );
    } catch (firstErr) {
      // Auto-respawn once on unexpected crash (never mask explicit invalid audio errors)
      if (!this.child && !this.disposed) {
        res = await this.sendCommand(
          {
            cmd: 'transcribe',
            audio_base64: audioBuffer.toString('base64'),
            format: isWav ? 'wav' : 'webm',
            language: options?.languageMode || 'en',
            prompt: options?.prompt || '',
          },
          timeoutMs
        );
      } else {
        throw firstErr;
      }
    }

    this.loaded = true;
    const rawText = String(res?.text || '').trim();
    const normalized = normalizeTechnicalTranscript(rawText);
    const modelUsed = String(res?.modelUsed || `local:${this.modelName}`);
    const debugTranscripts = process.env.DEBUG_AUDIO_TRANSCRIPTS === '1';

    if (rawText) {
      if (debugTranscripts) {
        console.log(
          `[Transcription] ${modelUsed} completed in ${res?.elapsedMs ?? 0}ms: "${normalized.correctedTranscript.slice(0, 80)}..."`
        );
      } else {
        console.log(
          `[Transcription] ${modelUsed} completed in ${res?.elapsedMs ?? 0}ms (chars=${normalized.correctedTranscript.length}, normFixes=${normalized.correctionsApplied.length})`
        );
      }
    }

    return {
      text: normalized.correctedTranscript,
      rawText: normalized.rawTranscript,
      correctionsApplied: normalized.correctionsApplied,
      segments: Array.isArray(res?.segments) ? res.segments : [],
      language: String(res?.language || 'en'),
      modelUsed,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.stopWorker();
  }
}
