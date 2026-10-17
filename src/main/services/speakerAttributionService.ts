/**
 * InterviewPilot — Speaker Attribution & Cross-Channel Echo Suppression Service (v3.4)
 *
 * Separates ASR text generation from speaker attribution & channel provenance:
 * - Treats Channel A (WASAPI loopback) as a remote rendering endpoint, NOT blindly
 *   as verified interviewer speech (filters system notifications/noise/fragment blips)
 * - Synchronizes timestamps across Channel A (remote) and Channel B (local mic)
 * - Detects acoustic speaker-bleed echoes via both lag-tolerant PCM cross-correlation
 *   and cross-channel transcript overlap within [-400ms, +3500ms]
 * - Introduces confidence scores + an explicit `UNCERTAIN` speaker state (never
 *   discarding ambiguous speech silently!)
 */

import type { SpeakerAttributionResult, SpeakerIdentity } from '../../shared/types';
import {
  classifyUtterance,
  isInterviewerBackchannel,
  isWhisperHallucination,
} from '../../shared/speechClassifier';

interface TimedUtteranceRef {
  text: string;
  tokens: string[];
  startMs: number;
  endMs: number;
  rmsPeak?: number;
  deviceName?: string;
}

interface LoopbackPcmRefFrame {
  samples: Float32Array;
  monoStartMs: number;
  monoEndMs: number;
  rms: number;
}

/**
 * Decodes a 16-bit PCM WAV buffer into normalized mono Float32 samples `[-1, 1]`.
 * Returns null cleanly for WebM/Opus or malformed buffers.
 */
export function decodeWav16kToFloat32(wavBuffer: Buffer): Float32Array | null {
  if (!wavBuffer || wavBuffer.length < 44) return null;
  if (
    wavBuffer.slice(0, 4).toString('ascii') !== 'RIFF' ||
    wavBuffer.slice(8, 12).toString('ascii') !== 'WAVE'
  ) {
    return null;
  }
  // Scan subchunks cleanly to locate 'data'
  let offset = 12;
  let dataStart = 44;
  let dataLength = wavBuffer.length - 44;
  while (offset + 8 <= wavBuffer.length) {
    const id = wavBuffer.slice(offset, offset + 4).toString('ascii');
    const size = wavBuffer.readUInt32LE(offset + 4);
    if (id === 'data') {
      dataStart = offset + 8;
      dataLength = Math.min(size, wavBuffer.length - dataStart);
      break;
    }
    offset += 8 + size + (size % 2);
  }
  const sampleCount = Math.floor(dataLength / 2);
  if (sampleCount <= 0) return null;
  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = wavBuffer.readInt16LE(dataStart + i * 2) / 32768.0;
  }
  return out;
}

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'is', 'are', 'was', 'were', 'in', 'on', 'to', 'of',
  'for', 'with', 'it', 'that', 'this', 'you', 'your', 'we', 'i', 'do', 'did',
]);

function normalizeTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w));
}

const FIRST_PERSON_ANCHOR_RE =
  /\b(?:i\s+(?:built|implemented|used|chose|designed|wrote|tested|verify|verified|handle|handled|store|stored|run|keep|kept|decoupled|added|put|set|prefer|think|usually|started|worked|managed|prevent|avoid|check|return)|for my|in my|my (?:approach|build|design|code|setup|solution|answer|system)|we (?:built|used|run|store)|so basically i|actually i|to answer)\b/i;

function boundedLevenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 2) return 3;
  const dp = Array.from({ length: a.length + 1 }, () => new Uint8Array(b.length + 1));
  for (let i = 0; i <= a.length; i++) dp[i][0] = i;
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[a.length][b.length];
}

function tokensFuzzyMatch(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length >= 5 && b.length >= 5) {
    if (boundedLevenshtein(a, b) <= 2) return true;
    // Shared 4-char suffix/prefix phonetic stem (e.g., rendering <-> lingering share "ring" suffix)
    if (Math.abs(a.length - b.length) <= 2 && a.slice(-4) === b.slice(-4)) return true;
  }
  return false;
}

/**
 * Lag-tolerant normalized cross-correlation over mono PCM buffers to quantify
 * whether local mic audio is physically echoing remote speaker loopback playback.
 */
export function computeAcousticEchoCorrelation(
  micSamples: Float32Array,
  refSamples: Float32Array,
  maxLagSamples = 1600
): number {
  if (!micSamples.length || !refSamples.length) return 0;
  const n = Math.min(micSamples.length, refSamples.length);
  if (n < 64) return 0;

  let refEnergy = 0;
  let micEnergy = 0;
  for (let i = 0; i < n; i++) {
    refEnergy += refSamples[i] * refSamples[i];
    micEnergy += micSamples[i] * micSamples[i];
  }
  const denom = Math.sqrt(refEnergy * micEnergy);
  if (denom < 1e-7) return 0;

  let bestCorr = 0;
  const lagBound = Math.min(maxLagSamples, Math.floor(n / 3));
  const lagStep = lagBound > 200 ? 4 : 1;

  for (let lag = -lagBound; lag <= lagBound; lag += lagStep) {
    let dot = 0;
    const start = Math.max(0, lag);
    const end = Math.min(n, n + lag);
    for (let i = start; i < end; i++) {
      dot += micSamples[i] * refSamples[i - lag];
    }
    const corr = Math.abs(dot) / denom;
    if (corr > bestCorr) bestCorr = corr;
  }

  return Number(Math.min(1, bestCorr).toFixed(4));
}

export class SpeakerAttributionService {
  private recentLoopbackSegments: TimedUtteranceRef[] = [];
  private recentMicSegments: TimedUtteranceRef[] = [];
  private recentLoopbackPcm: LoopbackPcmRefFrame[] = [];
  private lastLoopbackActivityMs = 0;
  private lastSubstantiveLoopbackMs = 0;
  private loopbackVadSpeaking = false;
  private lastLoopbackVadSpeechMs = 0;
  private readonly bufferWindowMs = 20_000;
  private sawPcmMicInput = false;

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.bufferWindowMs;
    this.recentLoopbackSegments = this.recentLoopbackSegments.filter((s) => s.endMs >= cutoff);
    this.recentMicSegments = this.recentMicSegments.filter((s) => s.endMs >= cutoff);
    this.recentLoopbackPcm = this.recentLoopbackPcm.filter((f) => f.monoEndMs >= cutoff);
  }

  recordLoopbackActivity(timestampMs = Date.now()): void {
    this.lastLoopbackActivityMs = Math.max(this.lastLoopbackActivityMs, timestampMs);
  }

  recordLoopbackVad(state: 'speech' | 'silence', monoMs = Date.now()): void {
    this.loopbackVadSpeaking = state === 'speech';
    if (state === 'speech') {
      this.lastLoopbackVadSpeechMs = Math.max(this.lastLoopbackVadSpeechMs, monoMs);
    }
  }

  /**
   * Feeds Channel A WASAPI loopback PCM directly upon capture (before ASR finishes)
   * so acoustic bleed on Channel B can be correlated against reference playback frames.
   */
  recordLoopbackPcmReference(
    wavOrPcm: Buffer | Float32Array,
    monoStartMs: number,
    monoEndMs: number
  ): void {
    const samples =
      wavOrPcm instanceof Float32Array ? wavOrPcm : decodeWav16kToFloat32(wavOrPcm);
    if (!samples || samples.length < 64) return;
    let energy = 0;
    for (let i = 0; i < samples.length; i++) {
      energy += samples[i] * samples[i];
    }
    const rms = Math.sqrt(energy / samples.length);
    // Keep downsampled envelope/window capped at 32k samples (~2s/frame max) to bound RAM
    const capped = samples.length > 32_000 ? samples.slice(0, 32_000) : samples;
    this.recentLoopbackPcm.push({ samples: capped, monoStartMs, monoEndMs, rms });
    if (this.recentLoopbackPcm.length > 16) {
      this.recentLoopbackPcm = this.recentLoopbackPcm.slice(-16);
    }
    this.prune(monoEndMs);
  }

  /**
   * Compares a raw PCM/WAV microphone segment against overlapping Channel A loopback PCM frames.
   */
  detectAcousticPcmEcho(
    micBufferOrPcm: Buffer | Float32Array,
    micMonoStartMs: number,
    micMonoEndMs: number
  ): { isEcho: boolean; correlation: number } {
    const micSamples =
      micBufferOrPcm instanceof Float32Array
        ? micBufferOrPcm
        : decodeWav16kToFloat32(micBufferOrPcm);
    if (!micSamples || micSamples.length < 64) {
      return { isEcho: false, correlation: 0 };
    }
    this.sawPcmMicInput = true;
    this.prune(micMonoEndMs);

    let bestCorr = 0;
    const cappedMic = micSamples.length > 32_000 ? micSamples.slice(0, 32_000) : micSamples;
    for (const ref of this.recentLoopbackPcm) {
      const overlaps =
        micMonoStartMs <= ref.monoEndMs + 1500 && micMonoEndMs >= ref.monoStartMs - 300;
      if (!overlaps) continue;
      const corr = computeAcousticEchoCorrelation(cappedMic, ref.samples);
      if (corr > bestCorr) bestCorr = corr;
    }

    return {
      isEcho: bestCorr >= 0.42,
      correlation: bestCorr,
    };
  }

  getEchoMitigationMode(): 'pcm_ref_and_textual' | 'webrtc_aec_and_textual_ref' {
    return this.sawPcmMicInput ? 'pcm_ref_and_textual' : 'webrtc_aec_and_textual_ref';
  }

  /**
   * True when Channel A WASAPI loopback has actively delivered real interviewer speech
   * recently (e.g. during a live micro1, Zoom, or Meet interview).
   */
  isDualChannelActive(nowMs = Date.now()): boolean {
    return this.lastSubstantiveLoopbackMs > 0 && nowMs - this.lastSubstantiveLoopbackMs <= 180_000;
  }

  /**
   * Checks whether a local microphone transcription acoustically echoes audio recently
   * captured on Windows WASAPI system loopback across [-1200ms, +7000ms] (single or merged window)
   * using both exact + fuzzy phonetic token similarity and overlapping playback awareness.
   */
  detectTextualEcho(
    micText: string,
    micStartMs: number,
    micEndMs?: number
  ): { isEcho: boolean; similarity: number; matchedRefText?: string; overlapPlayback: boolean } {
    const refEndBoundary = micEndMs ?? micStartMs;
    this.prune(refEndBoundary);
    const micTokens = normalizeTokens(micText);
    const overlapPlayback =
      this.loopbackVadSpeaking ||
      (this.lastLoopbackVadSpeechMs > 0 &&
        micStartMs <= this.lastLoopbackVadSpeechMs + 2500 &&
        refEndBoundary >= this.lastLoopbackVadSpeechMs - 1500) ||
      this.recentLoopbackSegments.some(
        (ref) => refEndBoundary >= ref.startMs - 1200 && micStartMs <= ref.endMs + 2500
      );

    if (micTokens.length < 2) {
      return { isEcho: false, similarity: 0, overlapPlayback };
    }
    const micJoined = micTokens.join(' ');
    const micSet = new Set(micTokens);

    const scoreAgainstTokens = (refTokens: string[]): number => {
      if (refTokens.length === 0) return 0;
      const refSet = new Set(refTokens);
      let overlap = 0;
      for (const tok of micSet) {
        if (refSet.has(tok) || refTokens.some((rt) => tokensFuzzyMatch(tok, rt))) {
          overlap++;
        }
      }
      const unionSize = new Set([...micSet, ...refSet]).size || 1;
      const jaccard = overlap / unionSize;
      const micRecall = overlap / micSet.size;
      const refJoined = refTokens.join(' ');
      const contiguousSubstring =
        (micTokens.length >= 3 && refTokens.length >= 3 && refJoined.includes(micJoined)) ||
        (refTokens.length >= 3 && micTokens.length >= 3 && micJoined.includes(refJoined));
      return contiguousSubstring ? Math.max(jaccard, 0.85) : Math.max(jaccard, micRecall * 0.85);
    };

    let bestSim = 0;
    let bestRef: string | undefined;
    const windowTokens: string[] = [];

    for (const ref of this.recentLoopbackSegments) {
      const withinWindow =
        refEndBoundary >= ref.startMs - 1200 && micStartMs <= ref.endMs + 7000;
      if (!withinWindow || ref.tokens.length === 0 || isInterviewerBackchannel(ref.text)) continue;

      windowTokens.push(...ref.tokens);
      const sim = scoreAgainstTokens(ref.tokens);
      if (sim > bestSim) {
        bestSim = sim;
        bestRef = ref.text;
      }
    }

    // Also test against concatenated multi-chunk loopback window (handles 5.5s rolling mic spanning 2 loopback chunks)
    if (windowTokens.length > 0) {
      const mergedSim = scoreAgainstTokens(windowTokens);
      if (mergedSim > bestSim) {
        bestSim = mergedSim;
        bestRef = bestRef || this.recentLoopbackSegments[this.recentLoopbackSegments.length - 1]?.text;
      }
    }

    const hasFirstPersonOwnership = FIRST_PERSON_ANCHOR_RE.test(micText);
    const isEcho = hasFirstPersonOwnership
      ? bestSim >= 0.72
      : bestSim >= 0.42 || (overlapPlayback && bestSim >= 0.28);

    return {
      isEcho,
      similarity: Number(bestSim.toFixed(2)),
      matchedRefText: bestRef,
      overlapPlayback,
    };
  }

  /**
   * Retroactive echo check used when a slow Channel A loopback transcript arrives 1-4s AFTER
   * a fast Channel B microphone chunk of the same room-bleed utterance was temporarily held.
   */
  isRetroactiveEchoOfLoopback(candidateSegText: string, loopbackText: string): boolean {
    const micTokens = normalizeTokens(candidateSegText);
    const refTokens = normalizeTokens(loopbackText);
    if (micTokens.length < 2 || refTokens.length < 3) return false;
    if (isInterviewerBackchannel(loopbackText)) return false;

    const micSet = new Set(micTokens);
    const refSet = new Set(refTokens);
    let overlap = 0;
    for (const tok of micSet) {
      if (refSet.has(tok) || refTokens.some((rt) => tokensFuzzyMatch(tok, rt))) {
        overlap++;
      }
    }
    const unionSize = new Set([...micSet, ...refSet]).size || 1;
    const jaccard = overlap / unionSize;
    const micRecall = overlap / micSet.size;
    const micJoined = micTokens.join(' ');
    const refJoined = refTokens.join(' ');
    const contiguous =
      micTokens.length >= 3 &&
      refTokens.length >= 3 &&
      (refJoined.includes(micJoined) || micJoined.includes(refJoined));
    const sim = contiguous ? Math.max(jaccard, 0.85) : Math.max(jaccard, micRecall * 0.85);

    const hasFirstPerson = FIRST_PERSON_ANCHOR_RE.test(candidateSegText);
    return hasFirstPerson ? sim >= 0.72 : sim >= 0.42;
  }

  attributeUtterance(input: {
    text: string;
    channel: 'microphone' | 'interviewer_loopback';
    deviceName?: string;
    startMs?: number;
    endMs?: number;
    monoStartMs?: number;
    monoEndMs?: number;
    rmsPeak?: number;
    activeSuggestion?: string;
    activeQuestion?: string;
    phase?: string;
    languageMode?: 'en' | 'auto';
    micAudioBuffer?: Buffer | Float32Array;
  }): SpeakerAttributionResult {
    const startMs = input.monoStartMs ?? input.startMs ?? Date.now();
    const endMs = input.monoEndMs ?? input.endMs ?? startMs;
    const clean = (input.text || '').trim();
    const words = clean.split(/\s+/).filter(Boolean);
    const tokens = normalizeTokens(clean);
    this.prune(endMs);

    // 1. Acoustic / System hallucination filter on any channel (respecting multilingual mode)
    if (!clean || isWhisperHallucination(clean, { languageMode: input.languageMode })) {
      return {
        speaker: 'SYSTEM_AUDIO',
        confidence: 0.9,
        isAcousticEcho: false,
        channel: input.channel,
        deviceName: input.deviceName,
        startMs,
        endMs,
        reason: 'Whisper silence artifact or non-speech sound',
      };
    }

    // 2. Cross-channel acoustic echo check on local microphone (PCM waveform correlation first, then textual bleed)
    if (input.channel === 'microphone') {
      if (input.micAudioBuffer) {
        const pcmEcho = this.detectAcousticPcmEcho(input.micAudioBuffer, startMs, endMs);
        if (pcmEcho.isEcho) {
          return {
            speaker: 'SYSTEM_AUDIO',
            confidence: Math.min(0.99, 0.78 + pcmEcho.correlation * 0.2),
            isAcousticEcho: true,
            channel: input.channel,
            deviceName: input.deviceName,
            startMs,
            endMs,
            reason: `PCM cross-correlation acoustic echo matching WASAPI loopback reference (corr=${pcmEcho.correlation})`,
          };
        }
      }
      const echo = this.detectTextualEcho(clean, startMs, endMs);
      if (echo.isEcho) {
        return {
          speaker: 'SYSTEM_AUDIO',
          confidence: Math.min(0.98, 0.72 + echo.similarity * 0.25),
          isAcousticEcho: true,
          channel: input.channel,
          deviceName: input.deviceName,
          startMs,
          endMs,
          reason: `Acoustic echo matching WASAPI loopback reference (similarity=${echo.similarity}, overlap=${echo.overlapPlayback})`,
        };
      }
    }

    // 3. Channel A: Windows WASAPI System Loopback (Remote Audio Endpoint)
    if (input.channel === 'interviewer_loopback') {
      this.recentLoopbackSegments.push({
        text: clean,
        tokens,
        startMs,
        endMs,
        rmsPeak: input.rmsPeak,
        deviceName: input.deviceName,
      });
      this.recordLoopbackActivity(endMs);

      const cls = classifyUtterance(clean, {
        activeSuggestion: input.activeSuggestion,
        activeQuestion: input.activeQuestion,
        hasActiveSuggestion: Boolean(input.activeSuggestion && input.activeSuggestion.length > 15),
        phase: input.phase,
      });

      if (isInterviewerBackchannel(clean)) {
        return {
          speaker: 'INTERVIEWER',
          confidence: 0.88,
          isAcousticEcho: false,
          channel: input.channel,
          deviceName: input.deviceName,
          startMs,
          endMs,
          reason: 'Remote interviewer listening backchannel',
        };
      }

      // Guard against non-question OS notification blips or cryptic 1-2 word audio pops
      if (words.length <= 2 && !clean.endsWith('?') && cls.role !== 'question') {
        return {
          speaker: words.length === 1 ? 'SYSTEM_AUDIO' : 'UNCERTAIN',
          confidence: words.length === 1 ? 0.8 : 0.52,
          isAcousticEcho: false,
          channel: input.channel,
          deviceName: input.deviceName,
          startMs,
          endMs,
          reason:
            words.length === 1
              ? 'Isolated system audio word — possible notification or blip'
              : 'Short ambiguous remote endpoint phrase held as UNCERTAIN',
        };
      }

      if (cls.role === 'question' || words.length >= 3 || clean.endsWith('?')) {
        this.lastSubstantiveLoopbackMs = Math.max(this.lastSubstantiveLoopbackMs, endMs);
        return {
          speaker: 'INTERVIEWER',
          confidence: cls.role === 'question' ? 0.93 : 0.84,
          isAcousticEcho: false,
          channel: input.channel,
          deviceName: input.deviceName,
          startMs,
          endMs,
          reason: `Verified remote speech via ${input.deviceName || 'WASAPI loopback'}`,
        };
      }

      return {
        speaker: 'UNCERTAIN',
        confidence: 0.54,
        isAcousticEcho: false,
        channel: input.channel,
        deviceName: input.deviceName,
        startMs,
        endMs,
        reason: 'Low-confidence remote endpoint audio',
      };
    }

    // 4. Channel B: Physical Microphone (Local Acoustic Source)
    this.recentMicSegments.push({
      text: clean,
      tokens,
      startMs,
      endMs,
      rmsPeak: input.rmsPeak,
      deviceName: input.deviceName,
    });

    const cls = classifyUtterance(clean, {
      activeSuggestion: input.activeSuggestion,
      activeQuestion: input.activeQuestion,
      hasActiveSuggestion: Boolean(input.activeSuggestion && input.activeSuggestion.length > 15),
      phase: input.phase,
    });

    // Dual-channel micro1/Meet lock: if Channel A loopback is delivering the interviewer's voice,
    // treat microphone speech as CANDIDATE whenever Artas speaks naturally, thinks aloud ("why did I..."),
    // or asks clarifying meta-questions ("do you want me to..."), while preserving explicit
    // external two-speaker barge-in cues ("Wait, hold on, why did you...").
    const isCandidateMetaOrSelfQuestion =
      /\b(do you want me|would you like me|should i|want me to|let me check|why did i|how did i|what i built|did i miss)\b/i.test(
        clean
      );
    if (this.isDualChannelActive(endMs) && (!cls.isBargeIn || isCandidateMetaOrSelfQuestion)) {
      return {
        speaker: 'CANDIDATE',
        confidence: 0.94,
        isAcousticEcho: false,
        channel: input.channel,
        deviceName: input.deviceName,
        startMs,
        endMs,
        reason: 'Dual-channel loopback active — microphone attributed to candidate',
      };
    }

    // In mic-only mode while candidate is answering, protect natural 1st-person reasoning from self-triggering
    const strongFirstPersonOwnership =
      /\b(i built|i implemented|i used|i chose|for my|in my project|so basically|what i did|why did i|how did i)\b/i.test(
        clean
      );
    if (input.phase === 'CANDIDATE_ANSWERING' && strongFirstPersonOwnership && !cls.isBargeIn) {
      return {
        speaker: 'CANDIDATE',
        confidence: 0.91,
        isAcousticEcho: false,
        channel: input.channel,
        deviceName: input.deviceName,
        startMs,
        endMs,
        reason: 'Candidate first-person speech preserved during active answer',
      };
    }

    let speaker: SpeakerIdentity;
    const scoreMargin = Math.abs(cls.scores.candidateScore - cls.scores.interviewerScore);

    if (cls.role === 'question') {
      speaker = 'INTERVIEWER';
    } else if (cls.role === 'answer') {
      // Short vague statement with low score margin and no 1st-person or echo anchor -> UNCERTAIN
      const hasStrongCandidateAnchor =
        cls.scores.candidateScore >= 50 || cls.echoRatio >= 0.35 || words.length >= 6;
      speaker = hasStrongCandidateAnchor ? 'CANDIDATE' : scoreMargin < 25 ? 'UNCERTAIN' : 'CANDIDATE';
    } else if (isInterviewerBackchannel(clean)) {
      speaker = 'INTERVIEWER';
    } else {
      speaker = 'UNCERTAIN';
    }

    return {
      speaker,
      confidence: speaker === 'UNCERTAIN' ? 0.51 : cls.confidence,
      isAcousticEcho: false,
      channel: input.channel,
      deviceName: input.deviceName,
      startMs,
      endMs,
      reason: cls.reason,
    };
  }

  reset(): void {
    this.recentLoopbackSegments = [];
    this.recentMicSegments = [];
    this.recentLoopbackPcm = [];
    this.lastLoopbackActivityMs = 0;
    this.lastSubstantiveLoopbackMs = 0;
    this.loopbackVadSpeaking = false;
    this.lastLoopbackVadSpeechMs = 0;
    this.sawPcmMicInput = false;
  }
}
