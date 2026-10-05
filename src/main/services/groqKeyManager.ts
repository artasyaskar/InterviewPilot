/**
 * InterviewPilot — Groq API Key Pool & Auto-Failover Manager
 *
 * Manages multiple Groq API keys to eliminate 429 Rate Limits:
 * - Loads keys from `.env` (GROQ_API_KEYS, GROQ_API_KEY_1, GROQ_API_KEY_2, etc.)
 * - Loads keys from `settings.json` (comma/newline separated)
 * - Load-balances requests across healthy keys (round-robin)
 * - Instant zero-delay failover when a key hits 429 rate limits
 */

import fs from 'fs';
import path from 'path';

export class GroqKeyManager {
  private keys: string[] = [];
  private currentIndex = 0;
  private keyCooldowns: Map<string, number> = new Map(); // key -> cooldown until epoch ms

  constructor() {
    this.reloadKeys();
  }

  /**
   * Reload and merge keys from both `.env` and optional settings string.
   */
  reloadKeys(settingsKeyString?: string): void {
    const rawKeys: string[] = [];

    // 1. Read from .env file directly
    try {
      // Look in current working directory and parent paths
      const possibleEnvPaths = [
        path.join(process.cwd(), '.env'),
        path.join(__dirname, '../../..', '.env'),
        path.join(__dirname, '../../../..', '.env'),
      ];

      for (const envPath of possibleEnvPaths) {
        if (fs.existsSync(envPath)) {
          const content = fs.readFileSync(envPath, 'utf8');
          const lines = content.split('\n');

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;

            // GROQ_API_KEYS=gsk_1,gsk_2,gsk_3
            if (trimmed.startsWith('GROQ_API_KEYS=')) {
              const val = trimmed.replace('GROQ_API_KEYS=', '').replace(/['"]/g, '').trim();
              val.split(/[,\s;\n]+/).forEach((k) => rawKeys.push(k.trim()));
            }

            // GROQ_API_KEY=gsk_... or GROQ_API_KEY_1=gsk_...
            const match = trimmed.match(/^GROQ_API_KEY(?:_\d+)?=(.+)$/i);
            if (match && match[1]) {
              const val = match[1].replace(/['"]/g, '').trim();
              val.split(/[,\s;\n]+/).forEach((k) => rawKeys.push(k.trim()));
            }
          }
          break;
        }
      }
    } catch (e) {
      console.warn('[GroqKeyManager] Notice: Could not read .env file:', e);
    }

    // 1.5 Also read from data/settings.json directly
    try {
      const possibleSettingsPaths = [
        path.join(process.cwd(), 'data', 'settings.json'),
        path.join(__dirname, '../../..', 'data', 'settings.json'),
        path.join(__dirname, '../../../..', 'data', 'settings.json'),
      ];
      for (const sPath of possibleSettingsPaths) {
        if (fs.existsSync(sPath)) {
          const raw = fs.readFileSync(sPath, 'utf8');
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed.groqApiKey === 'string') {
            parsed.groqApiKey.split(/[,\s;\n]+/).forEach((k: string) => rawKeys.push(k.trim()));
          }
          break;
        }
      }
    } catch {
      // Ignore settings file read errors
    }

    // 2. Read from settings string (which can be comma, semicolon, or newline separated)
    if (settingsKeyString && typeof settingsKeyString === 'string') {
      settingsKeyString.split(/[,\s;\n]+/).forEach((k) => rawKeys.push(k.trim()));
    }

    // 3. Clean, validate, and deduplicate
    const uniqueKeys = new Set<string>();
    for (const key of rawKeys) {
      const clean = key.trim();
      // Valid Groq keys start with 'gsk_' or are at least 25 characters
      if (clean && (clean.startsWith('gsk_') || clean.length >= 25)) {
        uniqueKeys.add(clean);
      }
    }

    this.keys = Array.from(uniqueKeys);

    if (this.keys.length > 0) {
      console.log(
        `[GroqKeyPool] 🚀 Key Pool active with ${this.keys.length} Groq API key(s) (Instant Auto-Failover Enabled)`
      );
    } else {
      console.warn('[GroqKeyPool] ⚠️ No valid Groq API keys found in .env or settings.');
    }
  }

  /**
   * Get the current healthy Groq API key.
   * Automatically bypasses keys that are currently in a 429 rate limit cooldown.
   */
  getActiveKey(): string {
    if (this.keys.length === 0) return '';

    const now = Date.now();
    // Search starting from currentIndex for a non-cooldown key
    for (let i = 0; i < this.keys.length; i++) {
      const idx = (this.currentIndex + i) % this.keys.length;
      const candidate = this.keys[idx];
      const cooldownUntil = this.keyCooldowns.get(candidate) || 0;

      if (now >= cooldownUntil) {
        this.currentIndex = (idx + 1) % this.keys.length;
        return candidate;
      }
    }

    // If all keys are in cooldown, return the one whose cooldown expires earliest
    let earliestKey = this.keys[0];
    let earliestTime = Infinity;
    for (const key of this.keys) {
      const time = this.keyCooldowns.get(key) || 0;
      if (time < earliestTime) {
        earliestTime = time;
        earliestKey = key;
      }
    }

    return earliestKey;
  }

  /**
   * Report a 429 rate limit hit for a key.
   * Immediately puts the key in cooldown and rotates to the next available healthy key.
   *
   * @param failedKey The key that encountered 429
   * @param cooldownSeconds Cooldown time (default 25s)
   * @returns Next healthy key to try immediately, or null if no alternative keys exist
   */
  reportRateLimit(failedKey: string, cooldownSeconds = 25): string | null {
    if (!failedKey) return null;

    const cooldownUntil = Date.now() + cooldownSeconds * 1000;
    this.keyCooldowns.set(failedKey, cooldownUntil);

    const maskedKey = failedKey.length > 10
      ? `${failedKey.slice(0, 6)}...${failedKey.slice(-4)}`
      : '***';

    console.warn(
      `[GroqKeyPool] ⚠️ Rate limit (429) on key [${maskedKey}]. Cooldown set for ${cooldownSeconds}s.`
    );

    // If we have alternative keys, rotate immediately
    if (this.keys.length > 1) {
      const nextKey = this.getActiveKey();
      if (nextKey && nextKey !== failedKey) {
        const nextMasked = `${nextKey.slice(0, 6)}...${nextKey.slice(-4)}`;
        console.log(`[GroqKeyPool] 🔄 Instantly rotated to next key [${nextMasked}] (0ms failover)`);
        return nextKey;
      }
    }

    return null;
  }

  /** Total number of unique keys in the pool */
  getKeyCount(): number {
    return this.keys.length;
  }

  /** All unique keys in the pool */
  getAllKeys(): string[] {
    return [...this.keys];
  }

  /** Check if any key is configured */
  hasKeys(): boolean {
    return this.keys.length > 0;
  }
}

// Global Singleton Instance
export const groqKeyManager = new GroqKeyManager();
