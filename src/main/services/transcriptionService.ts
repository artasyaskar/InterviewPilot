/**
 * InterviewPilot — Transcription Service (Groq Cloud Whisper + Dual-Model Failover + Deterministic Normalization)
 *
 * - Supports both WebM (browser MediaRecorder) and WAV (Windows WASAPI Loopback)
 * - Auto-detects container via RIFF header and sets filename + MIME Content-Type accurately
 * - Enforces request timeouts via AbortSignal.timeout so stalled network requests cannot wedge pipelines
 * - Dual-model failover: `whisper-large-v3-turbo` -> `whisper-large-v3` with multi-key rotation
 * - Preserves immutable `rawText` alongside conservative deterministic `text` normalization
 * - Sanitizes all logged/thrown errors to ensure zero API key leakage
 */

import type { TranscriptionResult, Settings } from '../../shared/types';
import { groqKeyManager } from './groqKeyManager';
import { sanitizeSecrets } from './securityUtils';
import { LocalWhisperService } from './localWhisperService';

const GROQ_WHISPER_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';

interface TechNormalizationRule {
  label: string;
  pattern: RegExp;
  replacement: string | ((match: string, ...args: any[]) => string);
}

const TECH_NORMALIZATION_RULES: TechNormalizationRule[] = [
  { label: 'OpportunityOS', pattern: /\b(?:Opportunity\s+OS|Oppertunity\s*OS|Opportunity\s+O\.?S\.?)\b/gi, replacement: 'OpportunityOS' },
  { label: 'Firebase Auth', pattern: /\bFirebase\s+Oath\b/gi, replacement: 'Firebase Auth' },
  { label: 'Firebase Authentication', pattern: /\bFirebase\s+Oathentication\b/gi, replacement: 'Firebase Authentication' },
  { label: 'Vertex AI', pattern: /\b(?:Vitex|Vortex)\s+A\.?I\.?\b/gi, replacement: 'Vertex AI' },
  { label: 'Next.js', pattern: /\b(?:Nextdoor\.?js|Next\s+0\.?js|NextJS)\b/gi, replacement: 'Next.js' },
  { label: 'Gemini', pattern: /\bChimini\b/gi, replacement: 'Gemini' },
  { label: 'FastAPI', pattern: /\bFast\s+API\b/gi, replacement: 'FastAPI' },
  { label: 'AFTERNET', pattern: /\b(?:After\s+Net|Afternet|After-net)\b/gi, replacement: 'AFTERNET' },
  { label: 'ORBIT ZERO', pattern: /\b(?:Orbit\s+Zero|OrbitZero)\b/gi, replacement: 'ORBIT ZERO' },
  { label: 'CubeSat', pattern: /\b(?:Quesat|Cue\s*-?\s*sat|Q\s*-?\s*sat|Cub\s*-?\s*sat|Kube\s*-?\s*sat|Cube\s+sat|Cubesat)\b/gi, replacement: 'CubeSat' },
  { label: 'NanoSat', pattern: /\bNano\s+sat\b/gi, replacement: 'NanoSat' },
  { label: 'OpenSCAD', pattern: /\b(?:Open\s+SCAD|Open\s+scad|Open\s+skad|OpenScad)\b/gi, replacement: 'OpenSCAD' },
  { label: 'SUPARCO', pattern: /\b(?:Suparco|Sooparco|Su\s+parco)\b/gi, replacement: 'SUPARCO' },
  { label: 'AegisFlow', pattern: /\b(?:Aegis\s+Flow|Agis\s*Flow|Egis\s*Flow)\b/gi, replacement: 'AegisFlow' },
  { label: 'GridPulse', pattern: /\bGrid\s+Pulse\b/gi, replacement: 'GridPulse' },
  { label: 'FreeRTOS', pattern: /\bFree\s+RTOS\b/gi, replacement: 'FreeRTOS' },
  { label: 'LoRa SX1276', pattern: /\b(?:Laura|Lora)\s+SX\s*-?\s*1276\b/gi, replacement: 'LoRa SX1276' },
  { label: 'BLE GATT', pattern: /\bBLE\s+(?:gat|cat)\b/gi, replacement: 'BLE GATT' },
  { label: 'UET Lahore', pattern: /\bU\.?\s*E\.?\s*T\.?\s+Lahore\b/gi, replacement: 'UET Lahore' },
  { label: 'Artas Yaskar', pattern: /\b(?:Artis|Arthus|Artus)\s+(?:Yaskar|Yasker|Yeskar)\b/gi, replacement: 'Artas Yaskar' },
  { label: 'InterviewPilot', pattern: /\bInterview\s+Pilot\b/gi, replacement: 'InterviewPilot' },
  { label: 'verifyIdToken', pattern: /\bverify\s+id\s+(tokens?)\b/gi, replacement: (_m, p1) => `verify ID ${String(p1).toLowerCase()}` },
];

/**
 * Conservatively fixes high-confidence phonetic ASR corruptions while NEVER inventing words
 * or discarding the raw transcript.
 */
export function normalizeTechnicalTranscript(rawText: string): {
  rawTranscript: string;
  correctedTranscript: string;
  correctionsApplied: string[];
} {
  const rawTranscript = (rawText || '').trim();
  if (!rawTranscript) {
    return { rawTranscript: '', correctedTranscript: '', correctionsApplied: [] };
  }
  let corrected = rawTranscript;
  const correctionsApplied: string[] = [];

  for (const rule of TECH_NORMALIZATION_RULES) {
    if (rule.pattern.test(corrected)) {
      rule.pattern.lastIndex = 0;
      const next =
        typeof rule.replacement === 'function'
          ? corrected.replace(rule.pattern, rule.replacement as any)
          : corrected.replace(rule.pattern, rule.replacement);
      if (next !== corrected) {
        corrected = next;
        correctionsApplied.push(rule.label);
      }
    }
    rule.pattern.lastIndex = 0;
  }

  return {
    rawTranscript,
    correctedTranscript: corrected,
    correctionsApplied,
  };
}

export type AsrMode = 'hybrid_free' | 'local_whisper' | 'groq_cloud';

export interface TranscriptionServiceOptions {
  fetchFn?: typeof fetch;
  getApiKey?: () => string;
  reportRateLimit?: (key: string, sec: number) => string | null;
  requestTimeoutMs?: number;
  languageMode?: 'en' | 'auto';
  asrMode?: AsrMode;
  localWhisperModel?: string;
  allowCloudFallbackInLocalMode?: boolean;
  localTranscriber?: (
    audioBuffer: Buffer,
    opts: { languageMode: 'en' | 'auto'; prompt: string }
  ) => Promise<TranscriptionResult & { modelUsed?: string }>;
}

export class TranscriptionService {
  private groqApiKey = '';
  private whisperModel = 'whisper-large-v3-turbo';
  private fallbackChain = ['whisper-large-v3-turbo', 'whisper-large-v3'];
  private languageMode: 'en' | 'auto' = 'en';
  private asrMode: AsrMode = 'hybrid_free';
  private allowCloudFallbackInLocalMode = true;
  private requestTimeoutMs = 4_500;
  private readonly technicalVocabPrompt =
    'Technical interview discussion with Artas Yaskar from UET Lahore about OpportunityOS, Next.js, React, TypeScript, Firebase Auth, Firestore, Vertex AI, Gemini, FastAPI, PostgreSQL, SQLite, Redis, Docker, Kubernetes, AegisFlow, AfterNet, Orbit Zero, CubeSat, OpenSCAD, SUPARCO, ESP32, Raspberry Pi 5, and LoRa SX1276.';
  private fetchFn: typeof fetch;
  private getApiKeyFn: () => string;
  private reportRateLimitFn: (key: string, sec: number) => string | null;
  private localWhisper: LocalWhisperService;
  private customLocalTranscriber?: (
    audioBuffer: Buffer,
    opts: { languageMode: 'en' | 'auto'; prompt: string }
  ) => Promise<TranscriptionResult & { modelUsed?: string }>;

  constructor(options?: TranscriptionServiceOptions) {
    this.fetchFn = options?.fetchFn || fetch;
    this.getApiKeyFn =
      options?.getApiKey || (() => groqKeyManager.getActiveKey() || this.groqApiKey);
    this.reportRateLimitFn =
      options?.reportRateLimit || ((k, s) => groqKeyManager.reportRateLimit(k, s));
    if (typeof options?.requestTimeoutMs === 'number' && options.requestTimeoutMs > 0) {
      this.requestTimeoutMs = options.requestTimeoutMs;
    }
    if (options?.languageMode) {
      this.languageMode = options.languageMode;
    }
    if (options?.asrMode) {
      this.asrMode = options.asrMode;
    }
    if (typeof options?.allowCloudFallbackInLocalMode === 'boolean') {
      this.allowCloudFallbackInLocalMode = options.allowCloudFallbackInLocalMode;
    }
    this.customLocalTranscriber = options?.localTranscriber;
    this.localWhisper = new LocalWhisperService({
      modelName: options?.localWhisperModel || 'tiny.en',
    });
  }

  getLanguageMode(): 'en' | 'auto' {
    return this.languageMode;
  }

  getAsrMode(): AsrMode {
    return this.asrMode;
  }

  getLocalWhisperStatus(): { running: boolean; loaded: boolean; model: string; lastError?: string } {
    return this.localWhisper.getStatus();
  }

  async warmupLocalWhisper(): Promise<void> {
    if (this.customLocalTranscriber) return;
    await this.localWhisper.warmup();
  }

  dispose(): void {
    this.localWhisper.dispose();
  }

  /** Detect audio container & mime metadata from raw buffer magic bytes */
  static detectAudioFormat(audioBuffer: Buffer): { filename: string; mimeType: string } {
    if (
      audioBuffer.length >= 12 &&
      audioBuffer.slice(0, 4).toString('ascii') === 'RIFF' &&
      audioBuffer.slice(8, 12).toString('ascii') === 'WAVE'
    ) {
      return { filename: `audio_${Date.now()}.wav`, mimeType: 'audio/wav' };
    }
    return { filename: `audio_${Date.now()}.webm`, mimeType: 'audio/webm' };
  }

  /** Update configuration from saved settings */
  configure(settings: Partial<Settings>): void {
    if (settings.groqApiKey && !settings.groqApiKey.includes('••••')) {
      this.groqApiKey = settings.groqApiKey;
      groqKeyManager.reloadKeys(settings.groqApiKey);
    }
    if (settings.whisperModel) {
      if (!settings.whisperModel.startsWith('whisper-')) {
        this.whisperModel = 'whisper-large-v3-turbo';
      } else {
        this.whisperModel = settings.whisperModel;
      }
    }
    if (settings.transcriptionLanguageMode === 'en' || settings.transcriptionLanguageMode === 'auto') {
      this.languageMode = settings.transcriptionLanguageMode;
    }
    if (
      settings.asrMode === 'hybrid_free' ||
      settings.asrMode === 'local_whisper' ||
      settings.asrMode === 'groq_cloud'
    ) {
      this.asrMode = settings.asrMode;
    }
    this.localWhisper.configure({
      pythonPath: settings.pythonPath,
      modelName: settings.localWhisperModel,
    });
    if (this.asrMode === 'local_whisper' && !this.customLocalTranscriber) {
      void this.warmupLocalWhisper().catch(() => {
        // Non-fatal background warmup; transcribe() surfaces any error cleanly
      });
    }
  }

  private async runLocalFallback(audioBuffer: Buffer): Promise<TranscriptionResult & { modelUsed?: string }> {
    if (this.customLocalTranscriber) {
      const res = await this.customLocalTranscriber(audioBuffer, {
        languageMode: this.languageMode,
        prompt: this.technicalVocabPrompt,
      });
      const norm = normalizeTechnicalTranscript(res.rawText || res.text || '');
      return {
        ...res,
        text: norm.correctedTranscript,
        rawText: res.rawText ?? norm.rawTranscript,
        correctionsApplied: res.correctionsApplied ?? norm.correctionsApplied,
        modelUsed: res.modelUsed || 'local:faster-whisper',
      };
    }
    return this.localWhisper.transcribe(audioBuffer, {
      languageMode: this.languageMode,
      prompt: this.technicalVocabPrompt,
    });
  }

  async transcribe(audioBuffer: Buffer): Promise<TranscriptionResult & { modelUsed?: string }> {
    if (this.asrMode === 'local_whisper') {
      try {
        return await this.runLocalFallback(audioBuffer);
      } catch (localErr: any) {
        const localMsg = sanitizeSecrets(localErr instanceof Error ? localErr.message : String(localErr));
        const hasCloudKey = Boolean(this.getApiKeyFn());
        if (this.allowCloudFallbackInLocalMode && hasCloudKey) {
          console.warn(`[Transcription] Local Whisper error (${localMsg}); failing over to Groq Cloud.`);
          return this.runCloudWhisper(audioBuffer, false);
        }
        throw localErr;
      }
    }
    return this.runCloudWhisper(audioBuffer, this.asrMode === 'hybrid_free');
  }

  private async runCloudWhisper(
    audioBuffer: Buffer,
    allowLocalFallbackOnFail: boolean
  ): Promise<TranscriptionResult & { modelUsed?: string }> {
    const modelChain = [
      this.whisperModel,
      ...this.fallbackChain.filter((m) => m !== this.whisperModel),
    ];
    let modelIdx = 0;
    const maxAttempts = Math.max(3, groqKeyManager.getKeyCount() + modelChain.length);
    let lastError: Error | null = null;
    let networkFailures = 0;
    const { filename, mimeType } = TranscriptionService.detectAudioFormat(audioBuffer);
    const debugTranscripts = process.env.DEBUG_AUDIO_TRANSCRIPTS === '1';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const activeKey = this.getApiKeyFn();
      if (!activeKey) {
        if (allowLocalFallbackOnFail) {
          console.warn('[Transcription] No Groq API key active; routing straight to free local faster-whisper.');
          return this.runLocalFallback(audioBuffer);
        }
        throw new Error(
          'No Groq API key configured. Add GROQ_API_KEYS in .env or Settings.'
        );
      }
      const currentModel = modelChain[modelIdx] || this.whisperModel;

      try {
        console.log(
          `[Transcription] Sending ${audioBuffer.length} bytes (${mimeType}) to ${currentModel} (attempt ${attempt}/${maxAttempts})...`
        );
        const startTime = Date.now();

        const boundary = `----formdata-${Date.now()}-${attempt}`;
        const parts: Buffer[] = [
          Buffer.from(
            `--${boundary}\r\n` +
              `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
              `Content-Type: ${mimeType}\r\n\r\n`
          ),
          audioBuffer,
          Buffer.from('\r\n'),
          Buffer.from(
            `--${boundary}\r\n` +
              `Content-Disposition: form-data; name="model"\r\n\r\n` +
              `${currentModel}\r\n`
          ),
          Buffer.from(
            `--${boundary}\r\n` +
              `Content-Disposition: form-data; name="response_format"\r\n\r\n` +
              `verbose_json\r\n`
          ),
          Buffer.from(
            `--${boundary}\r\n` +
              `Content-Disposition: form-data; name="temperature"\r\n\r\n` +
              `0\r\n`
          ),
          Buffer.from(
            `--${boundary}\r\n` +
              `Content-Disposition: form-data; name="prompt"\r\n\r\n` +
              `${this.technicalVocabPrompt}\r\n`
          ),
          ...(this.languageMode === 'en'
            ? [
                Buffer.from(
                  `--${boundary}\r\n` +
                    `Content-Disposition: form-data; name="language"\r\n\r\n` +
                    `en\r\n`
                ),
              ]
            : []),
          Buffer.from(`--${boundary}--\r\n`),
        ];

        const timeoutSignal =
          typeof AbortSignal !== 'undefined' && typeof (AbortSignal as any).timeout === 'function'
            ? (AbortSignal as any).timeout(this.requestTimeoutMs)
            : undefined;

        const response = await this.fetchFn(GROQ_WHISPER_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${activeKey}`,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
          },
          body: Buffer.concat(parts),
          ...(timeoutSignal ? { signal: timeoutSignal } : {}),
        });

        if (response.status === 429 || response.status >= 500) {
          this.reportRateLimitFn(activeKey, 20);
          if (modelIdx + 1 < modelChain.length) {
            modelIdx++;
            console.warn(
              `[Transcription] HTTP ${response.status} on ${currentModel}; failing over to ${modelChain[modelIdx]}`
            );
          }
          lastError = new Error(`Groq Whisper API HTTP ${response.status}`);
          continue;
        }

        if (!response.ok) {
          const errorText = sanitizeSecrets(await response.text());
          throw new Error(`Groq Whisper API error (${response.status}): ${errorText}`);
        }

        const data = (await response.json()) as any;
        const elapsed = Date.now() - startTime;
        const rawSegments: any[] = Array.isArray(data.segments) ? data.segments : [];
        const rawText = (data.text || '').trim();

        if (rawSegments.length > 0) {
          const allNoSpeech = rawSegments.every((s) => Number(s?.no_speech_prob ?? 0) >= 0.72);
          const allLowLogProb =
            rawText.length < 48 &&
            rawSegments.every((s) => typeof s?.avg_logprob === 'number' && s.avg_logprob < -1.05);
          if (allNoSpeech || allLowLogProb) {
            console.log(
              `[Transcription] Suppressed silence/low-confidence segment (${rawSegments.length} segs, ${elapsed}ms)`
            );
            return {
              text: '',
              rawText: '',
              correctionsApplied: [],
              segments: [],
              language: data.language || 'en',
              modelUsed: currentModel,
            };
          }
        }

        const normalized = normalizeTechnicalTranscript(rawText);
        if (debugTranscripts) {
          console.log(
            `[Transcription] ${currentModel} completed in ${elapsed}ms: "${normalized.correctedTranscript.slice(0, 80)}..."`
          );
        } else {
          console.log(
            `[Transcription] ${currentModel} completed in ${elapsed}ms (chars=${normalized.correctedTranscript.length}, normFixes=${normalized.correctionsApplied.length})`
          );
        }

        const segments = rawSegments.map((seg: any) => ({
          text: (seg.text || '').trim(),
          start: seg.start || 0,
          end: seg.end || 0,
          confidence: seg.avg_logprob || 0,
        }));

        return {
          text: normalized.correctedTranscript,
          rawText: normalized.rawTranscript,
          correctionsApplied: normalized.correctionsApplied,
          segments,
          language: data.language || 'en',
          modelUsed: currentModel,
        };
      } catch (error: any) {
        const msg = sanitizeSecrets(error instanceof Error ? error.message : String(error));
        lastError = new Error(msg);
        networkFailures++;
        console.warn(`[Transcription] Attempt ${attempt} failed: ${msg}`);
        // NEVER reportRateLimit on local socket/DNS/timeout network errors (prevents false key-pool cooldown!)
        if (networkFailures >= 2) {
          break;
        }
        await new Promise((r) => setTimeout(r, networkFailures === 1 ? 200 : 500));
      }
    }

    if (allowLocalFallbackOnFail) {
      try {
        console.warn('[Transcription] Cloud ASR unavailable/throttled; falling over to free local faster-whisper...');
        return await this.runLocalFallback(audioBuffer);
      } catch (localErr: any) {
        const localMsg = sanitizeSecrets(localErr instanceof Error ? localErr.message : String(localErr));
        throw new Error(`${lastError?.message || 'Cloud ASR failed'} | Local fallback failed: ${localMsg}`);
      }
    }

    throw lastError || new Error('Transcription failed after trying all keys & models.');
  }
}
