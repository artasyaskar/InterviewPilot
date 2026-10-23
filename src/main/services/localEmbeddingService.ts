/**
 * InterviewPilot — Local CPU Semantic Embedding Service
 *
 * Supervises `tools/embedding_worker.py` (`sentence-transformers/all-MiniLM-L6-v2`, 384-dim)
 * for 100% free, offline dense vector retrieval combined with Okapi BM25 via RRF.
 * Degrades cleanly to `unavailable` if Python/model cannot start without crashing the app.
 */

import { ChildProcessWithoutNullStreams, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

interface PendingRpc {
  resolve: (val: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class LocalEmbeddingService {
  private pythonPath = 'python';
  private worker: ChildProcessWithoutNullStreams | null = null;
  private ready = false;
  private unavailableReason = '';
  private startPromise: Promise<boolean> | null = null;
  private lineBuffer = '';
  private pending = new Map<string, PendingRpc>();
  private rpcSeq = 0;
  private modelName = 'Xenova/all-MiniLM-L6-v2-int8-onnx';

  configure(pythonPath?: string): void {
    if (pythonPath && pythonPath.trim()) {
      this.pythonPath = pythonPath.trim();
    }
  }

  isReady(): boolean {
    return this.ready;
  }

  getModelName(): string {
    return this.modelName;
  }

  getUnavailableReason(): string {
    return this.unavailableReason;
  }

  private resolveScriptPath(): string {
    const candidates = [
      path.join(process.cwd(), 'tools', 'embedding_worker.py'),
      path.join(__dirname, '../../../tools/embedding_worker.py'),
      path.join(__dirname, '../../../../tools/embedding_worker.py'),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return candidates[0];
  }

  async ensureReady(timeoutMs = 120_000): Promise<boolean> {
    if (this.ready && this.worker && !this.worker.killed) {
      return true;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    const scriptPath = this.resolveScriptPath();
    if (!fs.existsSync(scriptPath)) {
      this.unavailableReason = `Missing worker script: ${scriptPath}`;
      return false;
    }

    this.startPromise = new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean, reason = '') => {
        if (settled) return;
        settled = true;
        clearTimeout(startupTimer);
        this.ready = ok;
        if (!ok) {
          this.unavailableReason = reason;
        } else {
          this.unavailableReason = '';
        }
        this.startPromise = null;
        resolve(ok);
      };

      const startupTimer = setTimeout(() => {
        finish(false, `MiniLM worker startup timed out after ${timeoutMs}ms`);
        this.dispose();
      }, timeoutMs);

      try {
        this.lineBuffer = '';
        this.worker = spawn(this.pythonPath, ['-u', scriptPath], {
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        this.worker.stdout.setEncoding('utf8');
        this.worker.stdout.on('data', (chunk: string) => {
          this.lineBuffer += chunk;
          const lines = this.lineBuffer.split(/\r?\n/);
          this.lineBuffer = lines.pop() || '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const msg = JSON.parse(trimmed);
              if (typeof msg.ready === 'boolean') {
                if (msg.ready) {
                  if (msg.model) this.modelName = msg.model;
                  console.log(`[LocalEmbedding] Ready (${this.modelName}, dim=${msg.dim || 384})`);
                  finish(true);
                } else {
                  finish(false, msg.error || 'MiniLM worker reported ready=false');
                }
                continue;
              }
              if (msg.id && this.pending.has(msg.id)) {
                const rpc = this.pending.get(msg.id)!;
                clearTimeout(rpc.timer);
                this.pending.delete(msg.id);
                rpc.resolve(msg);
              }
            } catch {
              // ignore non-JSON progress lines
            }
          }
        });

        this.worker.stderr.setEncoding('utf8');
        this.worker.stderr.on('data', (errTxt: string) => {
          const clean = errTxt.trim();
          if (clean && !/Fetching|Downloading|Loading weights/i.test(clean)) {
            console.warn('[LocalEmbedding stderr]', clean.slice(0, 300));
          }
        });

        this.worker.on('error', (err) => {
          finish(false, err.message || String(err));
        });

        this.worker.on('exit', (code) => {
          const wasReady = this.ready;
          this.ready = false;
          this.worker = null;
          for (const [id, rpc] of this.pending.entries()) {
            clearTimeout(rpc.timer);
            rpc.reject(new Error(`LocalEmbedding worker exited (${code})`));
            this.pending.delete(id);
          }
          if (!wasReady) {
            finish(false, `MiniLM worker exited early with code ${code}`);
          }
        });
      } catch (err: any) {
        finish(false, err?.message || String(err));
      }
    });

    return this.startPromise;
  }

  private sendRpc(payload: Record<string, any>, timeoutMs = 30_000): Promise<any> {
    if (!this.worker || !this.ready || !this.worker.stdin.writable) {
      return Promise.reject(new Error('LocalEmbedding worker not ready'));
    }
    const id = `emb_${++this.rpcSeq}`;
    const line = JSON.stringify({ ...payload, id }) + '\n';

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LocalEmbedding RPC "${payload.cmd}" timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.worker!.stdin.write(line, 'utf8');
    });
  }

  async embed(text: string): Promise<number[] | null> {
    const ok = await this.ensureReady();
    if (!ok) return null;
    try {
      const res = await this.sendRpc({ cmd: 'embed', text });
      if (res?.ok && Array.isArray(res.vector)) {
        return res.vector;
      }
    } catch (e) {
      console.warn('[LocalEmbedding] embed failed:', e);
    }
    return null;
  }

  async embedBatch(texts: string[]): Promise<Array<number[] | null>> {
    if (texts.length === 0) return [];
    const ok = await this.ensureReady();
    if (!ok) return texts.map(() => null);
    try {
      const res = await this.sendRpc({ cmd: 'embed_batch', texts }, 90_000);
      if (res?.ok && Array.isArray(res.vectors)) {
        return res.vectors;
      }
    } catch (e) {
      console.warn('[LocalEmbedding] embedBatch failed:', e);
    }
    return texts.map(() => null);
  }

  dispose(): void {
    this.ready = false;
    this.startPromise = null;
    for (const [id, rpc] of this.pending.entries()) {
      clearTimeout(rpc.timer);
      rpc.reject(new Error('LocalEmbedding disposed'));
      this.pending.delete(id);
    }
    if (this.worker) {
      try {
        this.worker.kill();
      } catch {
        // ignore
      }
      this.worker = null;
    }
  }
}
