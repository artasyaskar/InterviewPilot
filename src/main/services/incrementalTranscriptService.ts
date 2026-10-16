/**
 * InterviewPilot — Incremental Transcript State Machine & Boundary Deduplicator (v3.4)
 *
 * Manages explicit transcript states (`INTERIM`, `STABLE`, `FINAL`, `REVISED`):
 * - Prevents premature AI triggers on unstable interim hypotheses
 * - Marks revised transcripts (`REVISED`) when Whisper / final audio corrects earlier words
 * - Deduplicates overlapping words across 5.5s rolling audio flush boundaries
 * - Provides normalized Word Error Rate (WER) calculation for benchmarking
 */

import type {
  IncrementalTranscriptEvent,
  SpeakerAttributionResult,
  TranscriptState,
} from '../../shared/types';

function normalizeWord(w: string): string {
  return w.toLowerCase().replace(/[^a-z0-9'-]/g, '');
}

/**
 * Merges consecutive rolling-VAD transcripts by removing 1..6 overlapping words
 * across the boundary without duplicating or dropping spoken terms.
 */
export function deduplicateRollingBoundary(
  previousText: string,
  nextText: string
): { merged: string; overlapWordsRemoved: number } {
  const prevClean = (previousText || '').trim();
  const nextClean = (nextText || '').trim();
  if (!prevClean) return { merged: nextClean, overlapWordsRemoved: 0 };
  if (!nextClean) return { merged: prevClean, overlapWordsRemoved: 0 };

  const prevWords = prevClean.split(/\s+/);
  const nextWords = nextClean.split(/\s+/);
  const maxOverlap = Math.min(6, prevWords.length, nextWords.length);

  let matchedLen = 0;
  for (let k = maxOverlap; k >= 1; k--) {
    const tail = prevWords.slice(prevWords.length - k).map(normalizeWord);
    const head = nextWords.slice(0, k).map(normalizeWord);
    if (tail.every((w, i) => w && w === head[i])) {
      matchedLen = k;
      break;
    }
  }

  const trimmedNext = nextWords.slice(matchedLen).join(' ').trim();
  const merged = trimmedNext ? `${prevClean} ${trimmedNext}`.trim() : prevClean;
  return { merged, overlapWordsRemoved: matchedLen };
}

/**
 * Standard word-level Levenshtein WER (`(S + D + I) / N_ref`).
 */
export function computeWordErrorRate(reference: string, hypothesis: string): number {
  const refWords = reference
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const hypWords = hypothesis
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

  if (refWords.length === 0) return hypWords.length === 0 ? 0 : 1;

  const dp = Array.from({ length: refWords.length + 1 }, () =>
    new Uint16Array(hypWords.length + 1)
  );
  for (let i = 0; i <= refWords.length; i++) dp[i][0] = i;
  for (let j = 0; j <= hypWords.length; j++) dp[0][j] = j;

  for (let i = 1; i <= refWords.length; i++) {
    for (let j = 1; j <= hypWords.length; j++) {
      const cost = refWords[i - 1] === hypWords[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }

  return Number((dp[refWords.length][hypWords.length] / refWords.length).toFixed(4));
}

export class IncrementalTranscriptService {
  private seq = 0;
  private activeInterimByChannel = new Map<
    string,
    { utteranceId: string; lastText: string; stablePrefix: string; startedAt: number }
  >();
  private lastFinalByChannel = new Map<
    string,
    { utteranceId: string; text: string; endMs: number; speaker: string }
  >();

  ingestInterim(
    channel: 'microphone' | 'interviewer_loopback',
    rawText: string,
    nowMs = Date.now(),
    speaker: SpeakerAttributionResult['speaker'] = 'UNCERTAIN'
  ): IncrementalTranscriptEvent & { shouldTriggerGeneration: boolean } {
    const clean = (rawText || '').trim();
    const existing = this.activeInterimByChannel.get(channel);
    const utteranceId =
      existing && nowMs - existing.startedAt < 6500
        ? existing.utteranceId
        : `utt_${channel}_${++this.seq}`;

    const prevWords = (existing?.lastText || '').split(/\s+/).filter(Boolean);
    const curWords = clean.split(/\s+/).filter(Boolean);

    let stableLen = 0;
    while (
      stableLen < prevWords.length &&
      stableLen < curWords.length &&
      normalizeWord(prevWords[stableLen]) === normalizeWord(curWords[stableLen])
    ) {
      stableLen++;
    }

    const stablePrefix = curWords.slice(0, stableLen).join(' ');
    const unstableTail = curWords.slice(stableLen).join(' ');
    const state: TranscriptState = stableLen >= 4 ? 'STABLE' : 'INTERIM';

    this.activeInterimByChannel.set(channel, {
      utteranceId,
      lastText: clean,
      stablePrefix,
      startedAt: existing?.startedAt || nowMs,
    });

    return {
      utteranceId,
      state,
      text: clean,
      previousText: existing?.lastText,
      stablePrefix,
      unstableTail,
      speaker,
      speakerConfidence: 0.5,
      channel,
      startMs: existing?.startedAt || nowMs,
      endMs: nowMs,
      shouldTriggerGeneration: false, // Wait for FINAL/REVISED before launching LLM generation
    };
  }

  ingestFinal(
    channel: 'microphone' | 'interviewer_loopback',
    rawText: string,
    speakerResult: SpeakerAttributionResult,
    options?: { isRollingContinuation?: boolean; isCorrection?: boolean; language?: string }
  ): IncrementalTranscriptEvent & { overlapWordsRemoved: number } {
    const clean = (rawText || '').trim();
    const interim = this.activeInterimByChannel.get(channel);
    const prevFinal = this.lastFinalByChannel.get(channel);

    let finalText = clean;
    let overlapWordsRemoved = 0;
    let state: TranscriptState = 'FINAL';
    let previousText: string | undefined;

    if (options?.isRollingContinuation && prevFinal && speakerResult.startMs - prevFinal.endMs < 6500) {
      const mergedRes = deduplicateRollingBoundary(prevFinal.text, clean);
      finalText = mergedRes.merged;
      overlapWordsRemoved = mergedRes.overlapWordsRemoved;
    }

    const correctedFromInterim =
      interim &&
      interim.lastText &&
      interim.lastText.toLowerCase() !== clean.toLowerCase() &&
      speakerResult.startMs - interim.startedAt < 8000;

    if (options?.isCorrection && prevFinal) {
      state = 'REVISED';
      previousText = prevFinal.text;
    } else if (correctedFromInterim) {
      const interimWords = interim!.lastText.split(/\s+/).filter(Boolean);
      const finalWords = clean.split(/\s+/).filter(Boolean);
      const minLen = Math.min(interimWords.length, finalWords.length);
      let differsEarly = false;
      for (let i = 0; i < Math.max(0, minLen - 1); i++) {
        if (normalizeWord(interimWords[i]) !== normalizeWord(finalWords[i])) {
          differsEarly = true;
          break;
        }
      }
      if (differsEarly) {
        state = 'REVISED';
        previousText = interim!.lastText;
      }
    }

    const utteranceId = interim?.utteranceId || `utt_${channel}_${++this.seq}`;
    this.activeInterimByChannel.delete(channel);
    this.lastFinalByChannel.set(channel, {
      utteranceId,
      text: clean,
      endMs: speakerResult.endMs,
      speaker: speakerResult.speaker,
    });

    return {
      utteranceId,
      state,
      text: finalText,
      previousText,
      stablePrefix: finalText,
      unstableTail: '',
      speaker: speakerResult.speaker,
      speakerConfidence: speakerResult.confidence,
      channel,
      startMs: speakerResult.startMs,
      endMs: speakerResult.endMs,
      language: options?.language,
      overlapWordsRemoved,
    };
  }

  reset(): void {
    this.activeInterimByChannel.clear();
    this.lastFinalByChannel.clear();
  }
}
