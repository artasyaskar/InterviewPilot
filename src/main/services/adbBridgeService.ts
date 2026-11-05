/**
 * InterviewPilot — Multi-Device USB ADB Reverse Bridge Service
 *
 * Resolves adb.exe across standard Windows SDK locations (even when absent from PATH),
 * enumerates all connected Android devices, and binds `adb -s <serial> reverse`
 * individually per device so multiple attached phones never fail with
 * "more than one device/emulator".
 */

import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import type { AdbDeviceInfo } from '../../shared/types';

const execFileAsync = promisify(execFile);

export type AdbExecFn = (
  file: string,
  args: string[],
  options: { timeout?: number }
) => Promise<{ stdout: string; stderr: string }>;

export interface AdbBridgeOptions {
  execFileFn?: AdbExecFn;
  recoveryCooldownMs?: number;
}

export class AdbBridgeService {
  private adbPath: string | null = null;
  private devices: AdbDeviceInfo[] = [];
  private watchdogTimer: NodeJS.Timeout | null = null;
  private watchdogActive = false;
  private boundPort = 3000;
  private lastSignature = '';
  private syncInFlight = false;
  private serverReady = false;
  private lastRecoveryAt = 0;
  private consecutiveErrors = 0;
  private lastErrorMsg = '';
  private execFn: AdbExecFn;
  private recoveryCooldownMs: number;

  constructor(options?: AdbBridgeOptions) {
    this.execFn =
      options?.execFileFn ||
      ((file, args, opts) => execFileAsync(file, args, opts));
    this.recoveryCooldownMs = options?.recoveryCooldownMs ?? 25_000;
  }

  /** Resolve adb.exe from PATH or known Windows Android SDK paths */
  async resolveAdbPath(): Promise<string | null> {
    if (this.adbPath && (this.adbPath === 'adb' || fs.existsSync(this.adbPath))) {
      return this.adbPath;
    }

    const candidates: string[] = [];
    if (process.env.ANDROID_HOME) {
      candidates.push(path.join(process.env.ANDROID_HOME, 'platform-tools', 'adb.exe'));
    }
    if (process.env.ANDROID_SDK_ROOT) {
      candidates.push(path.join(process.env.ANDROID_SDK_ROOT, 'platform-tools', 'adb.exe'));
    }
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(path.join(localAppData, 'Android', 'Sdk', 'platform-tools', 'adb.exe'));
    candidates.push('C:\\platform-tools\\adb.exe');

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        this.adbPath = candidate;
        return candidate;
      }
    }

    try {
      await this.execFn('adb', ['version'], { timeout: 2500 });
      this.adbPath = 'adb';
      return 'adb';
    } catch {
      this.adbPath = null;
      return null;
    }
  }

  getNextPollDelayMs(baseIntervalMs = 4000): number {
    if (this.consecutiveErrors <= 0) return baseIntervalMs;
    if (this.consecutiveErrors <= 2) return Math.max(baseIntervalMs, 8000);
    return Math.max(baseIntervalMs, 15_000);
  }

  getWatchdogStats(): { serverReady: boolean; consecutiveErrors: number; lastRecoveryAt: number } {
    return {
      serverReady: this.serverReady,
      consecutiveErrors: this.consecutiveErrors,
      lastRecoveryAt: this.lastRecoveryAt,
    };
  }

  async ensureAdbServer(adb: string): Promise<boolean> {
    if (this.serverReady) return true;
    try {
      await this.execFn(adb, ['start-server'], { timeout: 15_000 });
      this.serverReady = true;
      return true;
    } catch (err: any) {
      const msg = String(err?.message || err).split(/\r?\n/)[0];
      if (msg !== this.lastErrorMsg) {
        this.lastErrorMsg = msg;
        console.warn(`[AdbBridge] adb start-server failed: ${msg}`);
      }
      this.serverReady = false;
      return false;
    }
  }

  async recoverAdbServer(adb: string): Promise<boolean> {
    const now = Date.now();
    if (now - this.lastRecoveryAt < this.recoveryCooldownMs) {
      return false;
    }
    this.lastRecoveryAt = now;
    try {
      await this.execFn(adb, ['kill-server'], { timeout: 5_000 }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 600));
      await this.execFn(adb, ['start-server'], { timeout: 15_000 });
      this.serverReady = true;
      this.lastErrorMsg = '';
      console.log('[AdbBridge] ADB daemon recovered cleanly.');
      return true;
    } catch (err: any) {
      const msg = String(err?.message || err).split(/\r?\n/)[0];
      if (msg !== this.lastErrorMsg) {
        this.lastErrorMsg = msg;
        console.warn(`[AdbBridge] ADB daemon recovery failed: ${msg}`);
      }
      this.serverReady = false;
      return false;
    }
  }

  getAdbPath(): string | null {
    return this.adbPath;
  }

  getDevices(): AdbDeviceInfo[] {
    return [...this.devices];
  }

  /**
   * Enumerate attached Android devices and bind `adb -s <serial> reverse tcp:<port> tcp:<port>`
   * for every device in `device` state.
   */
  async syncReversePort(port = this.boundPort): Promise<AdbDeviceInfo[]> {
    this.boundPort = port;
    const adb = await this.resolveAdbPath();
    if (!adb) {
      this.devices = [];
      return [];
    }

    try {
      if (!this.serverReady) {
        await this.ensureAdbServer(adb);
      }

      const { stdout } = await this.execFn(adb, ['devices', '-l'], { timeout: 10_000 });
      const lines = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('List of devices') && !l.startsWith('*'));

      const parsed: AdbDeviceInfo[] = [];

      for (const line of lines) {
        const parts = line.split(/\s+/);
        if (parts.length < 2) continue;
        const serial = parts[0];
        const state = parts[1];
        const modelMatch = line.match(/model:([^\s]+)/);
        const model = modelMatch ? modelMatch[1].replace(/_/g, ' ') : serial;

        if (state !== 'device') {
          parsed.push({
            serial,
            state,
            model,
            reverseBound: false,
            lastError: `Device state is "${state}" (unlock phone / accept USB debugging prompt)`,
          });
          continue;
        }

        try {
          await this.execFn(
            adb,
            ['-s', serial, 'reverse', `tcp:${port}`, `tcp:${port}`],
            { timeout: 6_000 }
          );
          parsed.push({ serial, state, model, reverseBound: true });
        } catch (err: any) {
          parsed.push({
            serial,
            state,
            model,
            reverseBound: false,
            lastError: err?.message || String(err),
          });
        }
      }

      this.serverReady = true;
      this.consecutiveErrors = 0;
      this.lastErrorMsg = '';
      this.devices = parsed;
      return parsed;
    } catch (err: any) {
      this.serverReady = false;
      this.consecutiveErrors += 1;
      const fullErr = String(err?.stderr || err?.message || err);
      const summary = fullErr.split(/\r?\n/).find((l) => l.trim().length > 0) || 'adb query failed';
      if (summary !== this.lastErrorMsg) {
        this.lastErrorMsg = summary;
        console.warn(`[AdbBridge] Query failed (${this.consecutiveErrors}): ${summary.slice(0, 160)}`);
      }
      if (/protocol fault|connection reset|daemon not running|sigterm|killed/i.test(fullErr)) {
        await this.recoverAdbServer(adb);
      }
      this.devices = [];
      return [];
    }
  }

  /**
   * Start adaptive background watchdog polling to auto-heal USB disconnect/reconnect & daemon resets.
   */
  startWatchdog(
    port = 3000,
    intervalMs = 4000,
    onChange?: (devices: AdbDeviceInfo[]) => void
  ): void {
    this.boundPort = port;
    this.stopWatchdog();
    this.watchdogActive = true;

    const scheduleNext = () => {
      if (!this.watchdogActive) return;
      const delay = this.getNextPollDelayMs(intervalMs);
      this.watchdogTimer = setTimeout(() => {
        void tick();
      }, delay);
    };

    const tick = async () => {
      if (!this.watchdogActive) return;
      if (this.syncInFlight) {
        scheduleNext();
        return;
      }
      this.syncInFlight = true;
      try {
        const list = await this.syncReversePort(this.boundPort);
        const sig = JSON.stringify(list);
        if (sig !== this.lastSignature) {
          this.lastSignature = sig;
          console.log(
            `[AdbBridge] Devices updated (${list.length}): ${
              list.map((d) => `${d.model}[${d.serial}]=${d.reverseBound ? 'USB_OK' : d.state}`).join(', ') || 'none'
            }`
          );
          onChange?.(list);
        }
      } finally {
        this.syncInFlight = false;
        scheduleNext();
      }
    };

    void tick();
  }

  stopWatchdog(): void {
    this.watchdogActive = false;
    if (this.watchdogTimer) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  /**
   * Launch the Mobile Companion URL directly in Chrome/Browser on attached Android phone(s).
   */
  async openUrlOnDevices(url: string, targetSerial?: string): Promise<{ launched: number; errors: string[] }> {
    const adb = await this.resolveAdbPath();
    if (!adb) {
      return { launched: 0, errors: ['adb.exe not found on this machine.'] };
    }

    const ready = (await this.syncReversePort(this.boundPort)).filter(
      (d) => d.state === 'device' && d.reverseBound && (!targetSerial || d.serial === targetSerial)
    );

    let launched = 0;
    const errors: string[] = [];

    for (const dev of ready) {
      try {
        // Launch directly in Chrome if present so Android does not pause on ResolverActivity chooser
        try {
          await execFileAsync(
            adb,
            [
              '-s',
              dev.serial,
              'shell',
              'am',
              'start',
              '-n',
              'com.android.chrome/com.google.android.apps.chrome.Main',
              '-a',
              'android.intent.action.VIEW',
              '-d',
              url,
            ],
            { timeout: 5000 }
          );
        } catch {
          await execFileAsync(
            adb,
            ['-s', dev.serial, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', url],
            { timeout: 5000 }
          );
        }
        launched++;
      } catch (err: any) {
        errors.push(`${dev.model} (${dev.serial}): ${err?.message || String(err)}`);
      }
    }

    if (ready.length === 0 && errors.length === 0) {
      errors.push('No authorized Android USB devices found.');
    }

    return { launched, errors };
  }
}
