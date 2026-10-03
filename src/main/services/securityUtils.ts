/**
 * InterviewPilot — Security & Secret-Hygiene Utilities
 *
 * - Masks API keys before sending settings over IPC/HTTP
 * - Scrubs leaked Groq/Gemini/Bearer tokens from logs and error payloads
 * - Generates cryptographically random 128-bit opaque IDs
 */

import crypto from 'crypto';

/**
 * Replace raw API keys and Bearer tokens anywhere in a log or error string.
 */
export function sanitizeSecrets(input: string): string {
  if (!input || typeof input !== 'string') return '';
  return input
    .replace(/gsk_[A-Za-z0-9_-]{8,}/g, 'gsk_[REDACTED]')
    .replace(/AIza[0-9A-Za-z_-]{16,}/g, 'AIza[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{12,}/gi, 'Bearer [REDACTED]');
}

/**
 * Mask an API key for display in Desktop Settings or HTTP GET /api/settings.
 */
export function maskApiKey(val?: string): string {
  if (!val || typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (!trimmed) return '';
  if (trimmed.length < 10) return '••••';
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

/**
 * Shallow-clone settings and mask sensitive API keys before serialization.
 */
export function maskSettings<T extends Record<string, any>>(raw: T): T {
  if (!raw || typeof raw !== 'object') return raw;
  const copy = { ...raw } as Record<string, any>;
  if (copy.groqApiKey) copy.groqApiKey = maskApiKey(copy.groqApiKey);
  if (copy.geminiApiKey) copy.geminiApiKey = maskApiKey(copy.geminiApiKey);
  return copy as T;
}

/**
 * Generate an unpredictable 128-bit opaque ID (e.g. for temporary screenshot frames).
 */
export function generateOpaqueId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(16).toString('hex')}`;
}
