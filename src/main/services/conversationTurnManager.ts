/**
 * InterviewPilot — Conversational Turn, Adaptive Endpointing, Speaker-Aware Barge-In & Memory Manager (v3.6)
 *
 * Pure Node/TypeScript orchestrator (zero Electron coupling):
 * - Coordinates SpeakerAttributionService (Channel A WASAPI vs Channel B Mic + PCM/textual echo ref)
 * - Adaptive endpointing & multi-part question accumulation synced with Channel A VAD state
 * - Distinguishes: mid-sentence pause, multi-part continuation, completed turn, barge-in,
 *   short follow-up, and backchannels
 * - Preserves immutable raw_transcript alongside corrected_transcript
 * - Maintains structured ConversationMemoryService turns with parent_turn_id linkage
 * - Uses monotonic generation IDs (`gen_1`, `gen_2`) + AbortController fencing
 */

import type {
  AdaptiveEndpointingConfig,
  AnswerLengthMode,
  ClaimVerificationResult,
  CompanionChatMessage,
  ConversationMemorySnapshot,
  ConversationPhase,
  IncrementalTranscriptEvent,
  InterruptionRecoveryContext,
  InterviewMode,
  LiveQualityEvaluation,
  SpeakerAttributionResult,
  SpeakerIdentity,
  TranscriptState,
  TurnStateSnapshot,
} from '../../shared/types';
import { monotonicNowMs } from '../../shared/monotonicClock';
import {
  classifyUtterance,
  computeAnchorCoverage,
  isInterviewerBackchannel,
  isWhisperHallucination,
} from '../../shared/speechClassifier';
import { SpeakerAttributionService } from './speakerAttributionService';
import {
  deduplicateRollingBoundary,
  IncrementalTranscriptService,
} from './incrementalTranscriptService';
import { ConversationMemoryService } from './conversationMemoryService';

export const DEFAULT_ADAPTIVE_ENDPOINTING_CONFIG: AdaptiveEndpointingConfig = {
  enabled: false,
  midSentenceSilenceMs: 1850,
  multiPartGraceMs: 900,
  shortFollowUpSilenceMs: 420,
  bargeInSilenceMs: 400,
  maxAccumulationMs: 18_000,
  candidateFinalizeSilenceMs: 9000,
};

export interface IngestDecision {
  role: 'question' | 'answer' | 'filler';
  speaker: SpeakerIdentity;
  speakerConfidence: number;
  isAcousticEcho: boolean;
  isBargeIn: boolean;
  isBackchannel: boolean;
  isUncertain: boolean;
  isAccumulating?: boolean;
  transcriptState: TranscriptState;
  extractedQuestion?: string;
  rawText?: string;
  triggered: boolean;
  ignoredReason?: string;
  attribution: SpeakerAttributionResult;
  transcriptEvent?: IncrementalTranscriptEvent;
}

export interface TriggerQuestionMeta {
  isBargeIn: boolean;
  rawQuestion?: string;
  candidateSpokenContext: string;
  chatHistory: Array<{ role: 'user' | 'assistant'; content: string }>;
  interviewMode: InterviewMode;
  answerLengthMode: AnswerLengthMode;
  generationId: string;
  previousGenerationId: string;
  interruptionContext?: InterruptionRecoveryContext;
  memorySnapshot: ConversationMemorySnapshot;
  monoStartMs?: number;
  monoEndMs?: number;
  confidence?: number;
}

export interface ConversationTurnManagerOptions {
  adaptiveEndpointing?: Partial<AdaptiveEndpointingConfig>;
  languageMode?: 'en' | 'auto';
}

interface PendingInterviewerTurn {
  channel: 'microphone' | 'interviewer_loopback';
  correctedText: string;
  rawText: string;
  monoStartMs: number;
  monoEndMs: number;
  wallStartIso: string;
  wallEndIso: string;
  isBargeIn: boolean;
  confidenceSum: number;
  segmentCount: number;
  mergedSeqs: number[];
  lastEndReason?: 'silence' | 'max_duration' | 'device_change' | 'shutdown';
  timer: NodeJS.Timeout | null;
  safetyTimer: NodeJS.Timeout | null;
}

const TRAILING_INCOMPLETE_RE =
  /(?:,|\b(?:and|or|but|so|because|since|while|when|where|if|that|which|how|what|why|for|to|with|about|into|the|a|an))$/i;

export class ConversationTurnManager {
  private phase: ConversationPhase = 'LISTENING';
  private interviewMode: InterviewMode = 'general';
  private answerLengthMode: AnswerLengthMode = 'auto';
  private isPinned = false;
  private languageMode: 'en' | 'auto' = 'en';
  private endpointingConfig: AdaptiveEndpointingConfig = {
    ...DEFAULT_ADAPTIVE_ENDPOINTING_CONFIG,
  };

  private activeQuestion = '';
  private activeRawQuestion = '';
  private activeQuestionMonoStartMs = 0;
  private activeQuestionMonoEndMs = 0;
  private activeQuestionConfidence = 0.9;
  private activeQuestionInterruption: 'none' | 'barge_in' | 'interrupted_candidate' = 'none';
  private activeQuestionChannel: 'microphone' | 'interviewer_loopback' | 'typed' = 'interviewer_loopback';

  private activeSuggestion = '';
  private activeGlanceAnchors: string[] = [];
  private candidateSpokenBuffer = '';
  private coveredAnchors: boolean[] = [];

  private lastBargeInText?: string;
  private bargeInCount = 0;
  private turnCount = 0;
  private lastDispatchedQuestion = '';
  private lastDispatchedAt = 0;

  // Monotonic generation IDs + race-safe abort controller
  private genCounter = 0;
  private currentGenerationId = '';
  private previousGenerationId = '';
  private activeAbortController: AbortController | null = null;
  private activeScreenSequence = 0;

  // Channel A & B real-time VAD states
  private channelVadState: Record<'interviewer_loopback' | 'microphone', 'speech' | 'silence'> = {
    interviewer_loopback: 'silence',
    microphone: 'silence',
  };

  // Adaptive multi-part interviewer accumulator & candidate response aggregation timer
  private pendingInterviewerTurn: PendingInterviewerTurn | null = null;
  private candidateFinalizeTimer: NodeJS.Timeout | null = null;

  // Uncertain speech hold buffer (never silently drop uncertain fragments)
  private uncertainPendingText = '';
  private uncertainPendingRawText = '';
  private uncertainPendingAt = 0;
  private uncertainTimer: NodeJS.Timeout | null = null;

  private chatHistory: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  private chatMessages: CompanionChatMessage[] = [];
  private transcriptLog: Array<{
    id: string;
    type: 'question' | 'answer' | 'system';
    text: string;
    channel: string;
    speaker?: SpeakerIdentity;
    isBargeIn?: boolean;
    timestamp: string;
  }> = [];

  private totalAnchorsOffered = 0;
  private totalAnchorsCovered = 0;
  private lastQuality: LiveQualityEvaluation | undefined;

  public readonly speakerAttribution = new SpeakerAttributionService();
  public readonly incrementalTranscript = new IncrementalTranscriptService();
  public readonly memory = new ConversationMemoryService();

  public onStateChanged?: (snapshot: TurnStateSnapshot) => void;
  public onTranscriptEvent?: (event: IncrementalTranscriptEvent) => void;
  public onTriggerQuestion?: (question: string, meta: TriggerQuestionMeta) => void;

  private lastSpeakerAttribution?: SpeakerAttributionResult;

  constructor(options?: ConversationTurnManagerOptions) {
    if (options?.adaptiveEndpointing) {
      this.endpointingConfig = {
        ...DEFAULT_ADAPTIVE_ENDPOINTING_CONFIG,
        ...options.adaptiveEndpointing,
      };
    }
    if (options?.languageMode) {
      this.languageMode = options.languageMode;
    }
  }

  configure(options: ConversationTurnManagerOptions): void {
    if (options.adaptiveEndpointing) {
      this.endpointingConfig = {
        ...this.endpointingConfig,
        ...options.adaptiveEndpointing,
      };
    }
    if (options.languageMode) {
      this.languageMode = options.languageMode;
    }
  }

  getEndpointingConfig(): AdaptiveEndpointingConfig {
    return { ...this.endpointingConfig };
  }

  getSnapshot(): TurnStateSnapshot {
    return {
      phase: this.isPinned ? 'PINNED' : this.phase,
      interviewMode: this.interviewMode,
      answerLengthMode: this.answerLengthMode,
      isPinned: this.isPinned,
      activeQuestion: this.activeQuestion,
      candidateSpokenBuffer: this.candidateSpokenBuffer,
      coveredAnchors: [...this.coveredAnchors],
      lastBargeInText: this.lastBargeInText,
      bargeInCount: this.bargeInCount,
      turnCount: this.turnCount,
      updatedAt: new Date().toISOString(),
      currentGenerationId: this.currentGenerationId,
      memory: this.memory.getSnapshot(),
      lastSpeakerAttribution: this.lastSpeakerAttribution,
      uncertainPendingText:
        this.pendingInterviewerTurn?.correctedText || this.uncertainPendingText || undefined,
      lastQuality: this.lastQuality,
    };
  }

  private emitState(): void {
    this.onStateChanged?.(this.getSnapshot());
  }

  setScreenSequence(seq: number): void {
    if (Number.isFinite(seq) && seq > 0) {
      this.activeScreenSequence = seq;
      this.memory.setScreenSequence(seq);
    }
  }

  setPinned(pinned: boolean): TurnStateSnapshot {
    this.isPinned = Boolean(pinned);
    if (!this.isPinned && this.phase === 'PINNED') {
      this.phase = this.activeSuggestion ? 'CANDIDATE_ANSWERING' : 'LISTENING';
    }
    this.emitState();
    return this.getSnapshot();
  }

  setInterviewMode(mode: InterviewMode): TurnStateSnapshot {
    this.interviewMode = mode;
    this.emitState();
    return this.getSnapshot();
  }

  setAnswerLengthMode(mode: AnswerLengthMode): TurnStateSnapshot {
    this.answerLengthMode = mode;
    this.emitState();
    return this.getSnapshot();
  }

  recordQualityEvaluation(evalRes: LiveQualityEvaluation): void {
    this.lastQuality = evalRes;
    this.emitState();
  }

  getLatestQuality(): LiveQualityEvaluation | undefined {
    return this.lastQuality;
  }

  getLastQuestionAndAnswer(): {
    question: string;
    answer: string;
    chatHistory: Array<{ role: 'user' | 'assistant'; content: string }>;
    interviewMode: InterviewMode;
    answerLengthMode: AnswerLengthMode;
  } {
    return {
      question: this.activeQuestion,
      answer: this.activeSuggestion,
      chatHistory: this.chatHistory.slice(-12),
      interviewMode: this.interviewMode,
      answerLengthMode: this.answerLengthMode,
    };
  }

  getChatHistory(limit = 16): Array<{ role: 'user' | 'assistant'; content: string }> {
    return this.chatHistory.slice(-limit);
  }

  getChatMessages(): CompanionChatMessage[] {
    return [...this.chatMessages];
  }

  upsertChatMessage(msg: CompanionChatMessage): void {
    const idx = this.chatMessages.findIndex(
      (existing) =>
        existing.id === msg.id ||
        (msg.generationId &&
          existing.role === msg.role &&
          existing.generationId === msg.generationId)
    );
    if (idx >= 0) {
      this.chatMessages[idx] = { ...this.chatMessages[idx], ...msg };
    } else {
      this.chatMessages.push(msg);
      if (this.chatMessages.length > 60) {
        this.chatMessages = this.chatMessages.slice(-60);
      }
    }
  }

  attachClaimCheck(generationId: string, claimCheck: ClaimVerificationResult): void {
    if (!generationId) return;
    const idx = this.chatMessages.findIndex(
      (m) => m.role === 'assistant' && m.generationId === generationId
    );
    if (idx >= 0) {
      this.chatMessages[idx] = { ...this.chatMessages[idx], claimCheck };
    }
  }

  appendHistoryTurn(userText: string, assistantText: string): void {
    const uClean = (userText || '').trim();
    const aClean = (assistantText || '').trim();
    if (!uClean || !aClean) return;
    const lastMsg = this.chatHistory[this.chatHistory.length - 1];
    if (!(lastMsg && lastMsg.role === 'assistant' && lastMsg.content === aClean)) {
      this.chatHistory.push({ role: 'user', content: uClean });
      this.chatHistory.push({ role: 'assistant', content: aClean });
      if (this.chatHistory.length > 20) {
        this.chatHistory = this.chatHistory.slice(-20);
      }
    }
  }

  /**
   * Starts a new monotonic generation, aborting any active generation immediately.
   */
  beginGeneration(
    question: string,
    providedGenId?: string,
    meta?: {
      rawQuestion?: string;
      monoStartMs?: number;
      monoEndMs?: number;
      confidence?: number;
      interruptionStatus?: 'none' | 'barge_in' | 'interrupted_candidate';
      channel?: 'microphone' | 'interviewer_loopback' | 'typed';
    }
  ): {
    generationId: string;
    previousGenerationId: string;
    signal: AbortSignal;
  } {
    if (
      providedGenId &&
      providedGenId === this.currentGenerationId &&
      this.activeAbortController &&
      !this.activeAbortController.signal.aborted
    ) {
      return {
        generationId: this.currentGenerationId,
        previousGenerationId: this.previousGenerationId,
        signal: this.activeAbortController.signal,
      };
    }

    if (this.activeAbortController) {
      this.activeAbortController.abort();
    }
    this.activeAbortController = new AbortController();
    this.previousGenerationId = this.currentGenerationId;
    this.currentGenerationId =
      providedGenId && providedGenId.startsWith('gen_')
        ? providedGenId
        : `gen_${++this.genCounter}`;

    this.activeQuestion = question;
    if (meta?.rawQuestion) this.activeRawQuestion = meta.rawQuestion;
    else this.activeRawQuestion = question;
    if (typeof meta?.monoStartMs === 'number') this.activeQuestionMonoStartMs = meta.monoStartMs;
    if (typeof meta?.monoEndMs === 'number') this.activeQuestionMonoEndMs = meta.monoEndMs;
    if (typeof meta?.confidence === 'number') this.activeQuestionConfidence = meta.confidence;
    if (meta?.interruptionStatus) this.activeQuestionInterruption = meta.interruptionStatus;
    if (meta?.channel) this.activeQuestionChannel = meta.channel;

    this.memory.setGenerationId(this.currentGenerationId);
    if (!this.isPinned) {
      this.phase = 'AI_GENERATING';
    }
    this.emitState();

    return {
      generationId: this.currentGenerationId,
      previousGenerationId: this.previousGenerationId,
      signal: this.activeAbortController.signal,
    };
  }

  isActiveGeneration(generationId?: string): boolean {
    if (!generationId) return true;
    return generationId === this.currentGenerationId;
  }

  markGenerating(question: string, generationId?: string): void {
    if (generationId && !this.isActiveGeneration(generationId)) return;
    this.activeQuestion = question;
    if (!this.isPinned) {
      this.phase = 'AI_GENERATING';
    }
    this.emitState();
  }

  /**
   * Commits finalized AI response ONLY if generationId matches active generation.
   * Prevents late chunks/responses from cancelled generations overwriting newer ones.
   */
  markAnswerReady(
    question: string,
    answer: string,
    glanceAnchors: string[] = [],
    generationId?: string,
    likelyFollowUps?: string[]
  ): boolean {
    if (generationId && this.currentGenerationId && generationId !== this.currentGenerationId) {
      return false;
    }

    if (this.activeGlanceAnchors.length > 0) {
      this.totalAnchorsOffered += this.activeGlanceAnchors.length;
      this.totalAnchorsCovered += this.coveredAnchors.filter(Boolean).length;
    }

    this.activeQuestion = question;
    this.activeSuggestion = answer;
    this.activeGlanceAnchors = Array.isArray(glanceAnchors) ? [...glanceAnchors] : [];
    this.candidateSpokenBuffer = '';
    this.coveredAnchors = this.activeGlanceAnchors.map(() => false);

    this.memory.recordTurn({
      generationId: generationId || this.currentGenerationId || `gen_${this.genCounter}`,
      question,
      rawQuestion: this.activeRawQuestion || question,
      aiAnswer: answer,
      followUps: likelyFollowUps,
      speaker: 'INTERVIEWER',
      channel: this.activeQuestionChannel,
      monoStartMs: this.activeQuestionMonoStartMs || undefined,
      monoEndMs: this.activeQuestionMonoEndMs || undefined,
      interruptionStatus: this.activeQuestionInterruption,
      confidence: this.activeQuestionConfidence,
      screenSeq: this.activeScreenSequence || undefined,
    });

    const lastMsg = this.chatHistory[this.chatHistory.length - 1];
    if (!(lastMsg && lastMsg.role === 'assistant' && lastMsg.content === answer)) {
      this.chatHistory.push({ role: 'user', content: question });
      this.chatHistory.push({ role: 'assistant', content: answer });
      if (this.chatHistory.length > 20) {
        this.chatHistory = this.chatHistory.slice(-20);
      }
    }

    if (!this.isPinned) {
      this.phase = 'CANDIDATE_ANSWERING';
    }
    this.emitState();
    return true;
  }

  /**
   * Receives live VAD transitions from Channel A / Channel B so adaptive endpointing
   * never finalizes a turn while the interviewer is still actively speaking.
   */
  notifyChannelVad(
    channel: 'interviewer_loopback' | 'microphone',
    state: 'speech' | 'silence',
    monoNowMs?: number
  ): void {
    const prev = this.channelVadState[channel];
    this.channelVadState[channel] = state;

    if (channel === 'interviewer_loopback') {
      this.speakerAttribution.recordLoopbackVad(state, monoNowMs);
    }

    if (!this.endpointingConfig.enabled) {
      return;
    }

    if (channel === 'microphone') {
      // Keep aggregating continuous 5.5s rolling candidate chunks while mic VAD is actively speaking
      if (state === 'speech' && this.candidateFinalizeTimer) {
        clearTimeout(this.candidateFinalizeTimer);
        this.candidateFinalizeTimer = null;
      } else if (state === 'silence' && prev === 'speech' && !this.candidateFinalizeTimer) {
        const candHoldMs = this.endpointingConfig.candidateFinalizeSilenceMs ?? 9000;
        this.candidateFinalizeTimer = setTimeout(() => {
          this.candidateFinalizeTimer = null;
          this.flushPendingCandidateResponse();
        }, candHoldMs);
      }
      return;
    }

    const pending = this.pendingInterviewerTurn;
    if (!pending || pending.channel !== 'interviewer_loopback') return;

    if (state === 'speech') {
      // Interviewer resumed speaking during pause window — suspend endpoint timer!
      if (pending.timer) {
        clearTimeout(pending.timer);
        pending.timer = null;
      }
    } else if (state === 'silence' && prev === 'speech' && !pending.timer) {
      this.armPendingEndpointTimer(pending);
    }
  }

  /**
   * Computes adaptive silence wait for the currently accumulated interviewer turn.
   */
  public computeAdaptiveSilenceDelayMs(
    accumulatedText: string,
    options?: {
      endReason?: 'silence' | 'max_duration' | 'device_change' | 'shutdown';
      isBargeIn?: boolean;
    }
  ): { delayMs: number; stateReason: string } {
    const clean = (accumulatedText || '').trim();
    const words = clean.split(/\s+/).filter(Boolean);
    const cfg = this.endpointingConfig;

    if (
      options?.endReason === 'max_duration' ||
      TRAILING_INCOMPLETE_RE.test(clean) ||
      this.isLoopbackLeadIn(clean) ||
      (!/[?!.]$/.test(clean) && words.length < 14)
    ) {
      return { delayMs: cfg.midSentenceSilenceMs, stateReason: 'mid_sentence_pause' };
    }

    const cls = classifyUtterance(clean, {
      activeSuggestion: this.activeSuggestion,
      activeQuestion: this.activeQuestion,
      hasActiveSuggestion: this.activeSuggestion.trim().length > 15,
      phase: this.phase,
    });

    if (options?.isBargeIn && words.length <= 12) {
      return { delayMs: cfg.bargeInSilenceMs, stateReason: 'genuine_barge_in' };
    }

    if (cls.isShortFollowUp || (words.length <= 9 && clean.endsWith('?'))) {
      return { delayMs: cfg.shortFollowUpSilenceMs, stateReason: 'short_followup' };
    }

    return { delayMs: cfg.multiPartGraceMs, stateReason: 'multi_part_grace' };
  }

  /**
   * Ingest an interim/partial hypothesis without triggering generation prematurely.
   */
  ingestInterim(
    rawText: string,
    channel: 'microphone' | 'interviewer_loopback' = 'microphone',
    nowMs = Date.now()
  ): IncrementalTranscriptEvent {
    const ev = this.incrementalTranscript.ingestInterim(channel, rawText, nowMs, 'UNCERTAIN');
    this.onTranscriptEvent?.(ev);
    return ev;
  }

  /**
   * Central synchronized speaker-attributed turn router for finalized/revised ASR segments.
   */
  ingestUtterance(
    rawText: string,
    channel: 'microphone' | 'interviewer_loopback' = 'microphone',
    meta?: {
      seq?: number;
      rawText?: string;
      startMs?: number;
      endMs?: number;
      monoStartMs?: number;
      monoEndMs?: number;
      rmsPeak?: number;
      deviceName?: string;
      isRollingContinuation?: boolean;
      isCorrection?: boolean;
      language?: string;
      endReason?: 'silence' | 'max_duration' | 'device_change' | 'shutdown';
      micAudioBuffer?: Buffer | Float32Array;
    }
  ): IngestDecision {
    const nowMs = meta?.endMs ?? Date.now();
    const startMs = meta?.startMs ?? nowMs;
    const monoEndMs = meta?.monoEndMs ?? monotonicNowMs();
    const monoStartMs = meta?.monoStartMs ?? Math.max(0, monoEndMs - Math.max(0, nowMs - startMs));
    let clean = (rawText || '').trim();
    let originalRaw = (meta?.rawText || clean).trim();

    // Merge held UNCERTAIN fragment if another utterance from same turn lands within 2.6s
    if (
      this.uncertainPendingText &&
      nowMs - this.uncertainPendingAt <= 2600 &&
      clean &&
      !isWhisperHallucination(clean, { languageMode: this.languageMode })
    ) {
      clean = `${this.uncertainPendingText} ${clean}`.trim();
      originalRaw = `${this.uncertainPendingRawText || this.uncertainPendingText} ${originalRaw}`.trim();
      this.clearUncertainBuffer();
    }

    const attribution = this.speakerAttribution.attributeUtterance({
      text: clean,
      channel,
      deviceName: meta?.deviceName,
      startMs,
      endMs: nowMs,
      monoStartMs,
      monoEndMs,
      rmsPeak: meta?.rmsPeak,
      activeSuggestion: this.activeSuggestion,
      activeQuestion: this.activeQuestion,
      phase: this.phase,
      languageMode: this.languageMode,
      micAudioBuffer: meta?.micAudioBuffer,
    });
    this.lastSpeakerAttribution = attribution;

    // 1. Acoustic echo or pure Whisper/system noise -> suppress cleanly
    if (
      attribution.isAcousticEcho ||
      !clean ||
      isWhisperHallucination(clean, { languageMode: this.languageMode })
    ) {
      return {
        role: 'filler',
        speaker: attribution.speaker,
        speakerConfidence: attribution.confidence,
        isAcousticEcho: attribution.isAcousticEcho,
        isBargeIn: false,
        isBackchannel: false,
        isUncertain: false,
        transcriptState: 'FINAL',
        rawText: originalRaw,
        triggered: false,
        ignoredReason: attribution.reason,
        attribution,
      };
    }

    if (attribution.speaker === 'SYSTEM_AUDIO' && !attribution.isAcousticEcho) {
      return {
        role: 'filler',
        speaker: 'SYSTEM_AUDIO',
        speakerConfidence: attribution.confidence,
        isAcousticEcho: false,
        isBargeIn: false,
        isBackchannel: false,
        isUncertain: false,
        transcriptState: 'FINAL',
        rawText: originalRaw,
        triggered: false,
        ignoredReason: attribution.reason,
        attribution,
      };
    }

    // Record Final/Revised incremental transcript event
    const transcriptEvent = this.incrementalTranscript.ingestFinal(
      channel,
      clean,
      attribution,
      {
        isRollingContinuation: meta?.isRollingContinuation,
        isCorrection: meta?.isCorrection,
        language: meta?.language,
      }
    );
    this.onTranscriptEvent?.(transcriptEvent);

    // 2. Contextual Backchannel Check (ONLY ignores standalone nods without interrogative tails!)
    if (isInterviewerBackchannel(clean)) {
      return {
        role: 'filler',
        speaker: 'INTERVIEWER',
        speakerConfidence: attribution.confidence,
        isAcousticEcho: false,
        isBargeIn: false,
        isBackchannel: true,
        isUncertain: false,
        transcriptState: transcriptEvent.state,
        rawText: originalRaw,
        triggered: false,
        ignoredReason: `Listening backchannel ignored (${channel})`,
        attribution,
        transcriptEvent,
      };
    }

    // 3. Explicit UNCERTAIN state: hold briefly for next clause rather than dropping silently!
    if (attribution.speaker === 'UNCERTAIN') {
      this.holdUncertainUtterance(clean, originalRaw, nowMs);
      return {
        role: 'filler',
        speaker: 'UNCERTAIN',
        speakerConfidence: attribution.confidence,
        isAcousticEcho: false,
        isBargeIn: false,
        isBackchannel: false,
        isUncertain: true,
        transcriptState: transcriptEvent.state,
        rawText: originalRaw,
        triggered: false,
        ignoredReason: 'Held in UNCERTAIN buffer pending confirmation',
        attribution,
        transcriptEvent,
      };
    }

    const currentlyActive =
      this.phase === 'CANDIDATE_ANSWERING' || this.phase === 'AI_GENERATING';

    // 4. Channel A Verified Interviewer Speech
    if (channel === 'interviewer_loopback' && attribution.speaker === 'INTERVIEWER') {
      // Retroactively remove any fast mic room-bleed echo captured 1-4s before Channel A Whisper finished
      const purgeRes = this.memory.purgeRetroactiveCandidateEcho(
        (segText) => this.speakerAttribution.isRetroactiveEchoOfLoopback(segText, clean),
        9000,
        monoEndMs
      );
      if (purgeRes.purgedCount > 0) {
        this.candidateSpokenBuffer = purgeRes.remainingText;
        console.log(
          `[TurnEngine:RETROACTIVE_ECHO_PURGED purged=${purgeRes.purgedCount} remainingChars=${purgeRes.remainingText.length}]`
        );
      }

      if (this.isPinned) {
        this.pushTranscript('question', clean, channel, 'INTERVIEWER', false);
        return {
          role: 'question',
          speaker: 'INTERVIEWER',
          speakerConfidence: attribution.confidence,
          isAcousticEcho: false,
          isBargeIn: false,
          isBackchannel: false,
          isUncertain: false,
          transcriptState: transcriptEvent.state,
          extractedQuestion: clean,
          rawText: originalRaw,
          triggered: false,
          ignoredReason: 'Active answer is pinned',
          attribution,
          transcriptEvent,
        };
      }

      if (this.endpointingConfig.enabled) {
        return this.accumulateInterviewerSegment({
          seq: meta?.seq,
          channel,
          correctedText: clean,
          rawText: originalRaw,
          monoStartMs,
          monoEndMs,
          wallStartMs: startMs,
          wallEndMs: nowMs,
          isBargeIn: currentlyActive,
          confidence: attribution.confidence,
          endReason: meta?.endReason,
          transcriptState: transcriptEvent.state,
          attribution,
          transcriptEvent,
        });
      }

      // Legacy synchronous path (when adaptiveEndpointing.enabled === false)
      if (this.isLoopbackLeadIn(clean)) {
        this.holdUncertainUtterance(clean, originalRaw, nowMs);
        return {
          role: 'filler',
          speaker: 'INTERVIEWER',
          speakerConfidence: attribution.confidence,
          isAcousticEcho: false,
          isBargeIn: false,
          isBackchannel: false,
          isUncertain: true,
          transcriptState: transcriptEvent.state,
          rawText: originalRaw,
          triggered: false,
          ignoredReason: 'Micro1 loopback lead-in held briefly for trailing question',
          attribution,
          transcriptEvent,
        };
      }

      this.pushTranscript('question', clean, channel, 'INTERVIEWER', currentlyActive);
      if (this.isDuplicateRecentQuestion(clean, Date.now())) {
        return {
          role: 'question',
          speaker: 'INTERVIEWER',
          speakerConfidence: attribution.confidence,
          isAcousticEcho: false,
          isBargeIn: false,
          isBackchannel: false,
          isUncertain: false,
          transcriptState: transcriptEvent.state,
          extractedQuestion: clean,
          rawText: originalRaw,
          triggered: false,
          ignoredReason: 'Duplicate question suppressed within 4s window',
          attribution,
          transcriptEvent,
        };
      }
      this.dispatchQuestion(clean, currentlyActive, {
        rawQuestion: originalRaw,
        monoStartMs,
        monoEndMs,
        confidence: attribution.confidence,
        channel,
      });
      return {
        role: 'question',
        speaker: 'INTERVIEWER',
        speakerConfidence: attribution.confidence,
        isAcousticEcho: false,
        isBargeIn: currentlyActive,
        isBackchannel: false,
        isUncertain: false,
        transcriptState: transcriptEvent.state,
        extractedQuestion: clean,
        rawText: originalRaw,
        triggered: true,
        attribution,
        transcriptEvent,
      };
    }

    // 5. Dual-channel safety lock: Channel B speech attributed to CANDIDATE
    if (attribution.speaker === 'CANDIDATE') {
      const candRecord = this.appendCandidateSpeech(clean, channel, {
        seq: meta?.seq,
        rawText: originalRaw,
        monoStartMs,
        monoEndMs,
        confidence: attribution.confidence,
      });
      if (!this.isPinned) {
        this.phase = 'CANDIDATE_ANSWERING';
      }
      this.emitState();
      return {
        role: 'answer',
        speaker: 'CANDIDATE',
        speakerConfidence: attribution.confidence,
        isAcousticEcho: false,
        isBargeIn: false,
        isBackchannel: false,
        isUncertain: false,
        isAccumulating: candRecord?.turn_status === 'accumulating',
        transcriptState: candRecord?.turn_status === 'accumulating' ? 'STABLE' : transcriptEvent.state,
        rawText: originalRaw,
        triggered: false,
        ignoredReason: attribution.reason,
        attribution,
        transcriptEvent,
      };
    }

    // 6. Channel B / Shared Mic Classification + Merged Barge-In Splitting
    const cls = classifyUtterance(clean, {
      activeSuggestion: this.activeSuggestion,
      activeQuestion: this.activeQuestion,
      hasActiveSuggestion: this.activeSuggestion.trim().length > 15,
      phase: this.phase,
    });

    if (cls.role === 'filler') {
      return {
        role: 'filler',
        speaker: attribution.speaker,
        speakerConfidence: attribution.confidence,
        isAcousticEcho: false,
        isBargeIn: false,
        isBackchannel: cls.isBackchannel,
        isUncertain: false,
        transcriptState: transcriptEvent.state,
        rawText: originalRaw,
        triggered: false,
        ignoredReason: cls.reason,
        attribution,
        transcriptEvent,
      };
    }

    if (cls.isBargeIn && cls.extractedQuestion) {
      if (cls.candidatePrefix) {
        this.appendCandidateSpeech(cls.candidatePrefix, channel, {
          monoStartMs,
          monoEndMs,
          interrupted: true,
        });
      }

      if (this.isPinned) {
        this.pushTranscript('question', cls.extractedQuestion, channel, 'INTERVIEWER', true);
        this.emitState();
        return {
          role: 'question',
          speaker: 'INTERVIEWER',
          speakerConfidence: Math.max(attribution.confidence, 0.88),
          isAcousticEcho: false,
          isBargeIn: true,
          isBackchannel: false,
          isUncertain: false,
          transcriptState: transcriptEvent.state,
          extractedQuestion: cls.extractedQuestion,
          rawText: originalRaw,
          triggered: false,
          ignoredReason: 'Active answer is pinned',
          attribution,
          transcriptEvent,
        };
      }

      if (this.endpointingConfig.enabled) {
        return this.accumulateInterviewerSegment({
          seq: meta?.seq,
          channel,
          correctedText: cls.extractedQuestion,
          rawText: cls.extractedQuestion,
          monoStartMs,
          monoEndMs,
          wallStartMs: startMs,
          wallEndMs: nowMs,
          isBargeIn: true,
          confidence: Math.max(attribution.confidence, 0.88),
          endReason: meta?.endReason,
          transcriptState: transcriptEvent.state,
          attribution,
          transcriptEvent,
        });
      }

      this.pushTranscript('question', cls.extractedQuestion, channel, 'INTERVIEWER', true);
      if (this.isDuplicateRecentQuestion(cls.extractedQuestion, Date.now())) {
        return {
          role: 'question',
          speaker: 'INTERVIEWER',
          speakerConfidence: Math.max(attribution.confidence, 0.88),
          isAcousticEcho: false,
          isBargeIn: false,
          isBackchannel: false,
          isUncertain: false,
          transcriptState: transcriptEvent.state,
          extractedQuestion: cls.extractedQuestion,
          rawText: originalRaw,
          triggered: false,
          ignoredReason: 'Duplicate question suppressed within 4s window',
          attribution,
          transcriptEvent,
        };
      }

      this.dispatchQuestion(cls.extractedQuestion, true, {
        rawQuestion: cls.extractedQuestion,
        monoStartMs,
        monoEndMs,
        confidence: Math.max(attribution.confidence, 0.88),
        channel,
      });
      return {
        role: 'question',
        speaker: 'INTERVIEWER',
        speakerConfidence: Math.max(attribution.confidence, 0.88),
        isAcousticEcho: false,
        isBargeIn: true,
        isBackchannel: false,
        isUncertain: false,
        transcriptState: transcriptEvent.state,
        extractedQuestion: cls.extractedQuestion,
        rawText: originalRaw,
        triggered: true,
        attribution,
        transcriptEvent,
      };
    }

    if (cls.role === 'answer') {
      const candRecord = this.appendCandidateSpeech(clean, channel, {
        seq: meta?.seq,
        rawText: originalRaw,
        monoStartMs,
        monoEndMs,
        confidence: attribution.confidence,
      });
      if (!this.isPinned) {
        this.phase = 'CANDIDATE_ANSWERING';
      }
      this.emitState();
      return {
        role: 'answer',
        speaker: 'CANDIDATE',
        speakerConfidence: attribution.confidence,
        isAcousticEcho: false,
        isBargeIn: false,
        isBackchannel: false,
        isUncertain: false,
        isAccumulating: candRecord?.turn_status === 'accumulating',
        transcriptState: candRecord?.turn_status === 'accumulating' ? 'STABLE' : transcriptEvent.state,
        rawText: originalRaw,
        triggered: false,
        ignoredReason: cls.reason,
        attribution,
        transcriptEvent,
      };
    }

    const questionText = cls.extractedQuestion || clean;

    if (this.isPinned) {
      this.pushTranscript('question', questionText, channel, 'INTERVIEWER', currentlyActive);
      return {
        role: 'question',
        speaker: 'INTERVIEWER',
        speakerConfidence: attribution.confidence,
        isAcousticEcho: false,
        isBargeIn: currentlyActive,
        isBackchannel: false,
        isUncertain: false,
        transcriptState: transcriptEvent.state,
        extractedQuestion: questionText,
        rawText: originalRaw,
        triggered: false,
        ignoredReason: 'Active answer is pinned',
        attribution,
        transcriptEvent,
      };
    }

    if (this.endpointingConfig.enabled) {
      return this.accumulateInterviewerSegment({
        seq: meta?.seq,
        channel,
        correctedText: questionText,
        rawText: originalRaw,
        monoStartMs,
        monoEndMs,
        wallStartMs: startMs,
        wallEndMs: nowMs,
        isBargeIn: currentlyActive,
        confidence: attribution.confidence,
        endReason: meta?.endReason,
        transcriptState: transcriptEvent.state,
        attribution,
        transcriptEvent,
      });
    }

    this.pushTranscript('question', questionText, channel, 'INTERVIEWER', currentlyActive);
    if (this.isDuplicateRecentQuestion(questionText, Date.now())) {
      return {
        role: 'question',
        speaker: 'INTERVIEWER',
        speakerConfidence: attribution.confidence,
        isAcousticEcho: false,
        isBargeIn: false,
        isBackchannel: false,
        isUncertain: false,
        transcriptState: transcriptEvent.state,
        extractedQuestion: questionText,
        rawText: originalRaw,
        triggered: false,
        ignoredReason: 'Duplicate question suppressed within 4s window',
        attribution,
        transcriptEvent,
      };
    }

    this.dispatchQuestion(questionText, currentlyActive, {
      rawQuestion: originalRaw,
      monoStartMs,
      monoEndMs,
      confidence: attribution.confidence,
      channel,
    });
    return {
      role: 'question',
      speaker: 'INTERVIEWER',
      speakerConfidence: attribution.confidence,
      isAcousticEcho: false,
      isBargeIn: currentlyActive,
      isBackchannel: false,
      isUncertain: false,
      transcriptState: transcriptEvent.state,
      extractedQuestion: questionText,
      rawText: originalRaw,
      triggered: true,
      attribution,
      transcriptEvent,
    };
  }

  private accumulateInterviewerSegment(params: {
    seq?: number;
    channel: 'microphone' | 'interviewer_loopback';
    correctedText: string;
    rawText: string;
    monoStartMs: number;
    monoEndMs: number;
    wallStartMs: number;
    wallEndMs: number;
    isBargeIn: boolean;
    confidence: number;
    endReason?: 'silence' | 'max_duration' | 'device_change' | 'shutdown';
    transcriptState: TranscriptState;
    attribution: SpeakerAttributionResult;
    transcriptEvent: IncrementalTranscriptEvent;
  }): IngestDecision {
    // Immediate barge-in preemption: cancel stale AI stream right away while accumulating new question
    if (params.isBargeIn && this.activeAbortController && !this.activeAbortController.signal.aborted) {
      this.activeAbortController.abort();
      this.phase = 'BARGE_IN_DETECTED';
    } else if (!this.isPinned) {
      this.phase = 'INTERVIEWER_SPEAKING';
    }

    let pending = this.pendingInterviewerTurn;
    if (pending) {
      if (pending.timer) {
        clearTimeout(pending.timer);
        pending.timer = null;
      }
      if (pending.safetyTimer) {
        clearTimeout(pending.safetyTimer);
        pending.safetyTimer = null;
      }
      pending.correctedText = deduplicateRollingBoundary(
        pending.correctedText,
        params.correctedText
      ).merged;
      pending.rawText = deduplicateRollingBoundary(pending.rawText, params.rawText).merged;
      pending.monoEndMs = Math.max(pending.monoEndMs, params.monoEndMs);
      pending.wallEndIso = new Date(params.wallEndMs).toISOString();
      pending.isBargeIn = pending.isBargeIn || params.isBargeIn;
      pending.confidenceSum += params.confidence;
      pending.segmentCount += 1;
      if (typeof params.seq === 'number') pending.mergedSeqs.push(params.seq);
      pending.lastEndReason = params.endReason;
    } else {
      pending = {
        channel: params.channel,
        correctedText: params.correctedText,
        rawText: params.rawText,
        monoStartMs: params.monoStartMs,
        monoEndMs: params.monoEndMs,
        wallStartIso: new Date(params.wallStartMs).toISOString(),
        wallEndIso: new Date(params.wallEndMs).toISOString(),
        isBargeIn: params.isBargeIn,
        confidenceSum: params.confidence,
        segmentCount: 1,
        mergedSeqs: typeof params.seq === 'number' ? [params.seq] : [],
        lastEndReason: params.endReason,
        timer: null,
        safetyTimer: null,
      };
      this.pendingInterviewerTurn = pending;
    }

    const totalAccumMs = pending.monoEndMs - pending.monoStartMs;
    if (totalAccumMs >= this.endpointingConfig.maxAccumulationMs) {
      const finalized = this.flushPendingInterviewerTurn();
      return {
        role: 'question',
        speaker: 'INTERVIEWER',
        speakerConfidence: params.confidence,
        isAcousticEcho: false,
        isBargeIn: Boolean(finalized?.isBargeIn ?? params.isBargeIn),
        isBackchannel: false,
        isUncertain: false,
        isAccumulating: false,
        transcriptState: 'FINAL',
        extractedQuestion: finalized?.question || pending.correctedText,
        rawText: finalized?.rawQuestion || pending.rawText,
        triggered: Boolean(finalized?.triggered),
        attribution: params.attribution,
        transcriptEvent: params.transcriptEvent,
      };
    }

    // Hold turn if Channel A is actively speaking right now; arm adaptive endpoint timer otherwise
    if (
      params.channel === 'interviewer_loopback' &&
      this.channelVadState.interviewer_loopback === 'speech'
    ) {
      const { delayMs } = this.computeAdaptiveSilenceDelayMs(pending.correctedText, {
        endReason: pending.lastEndReason,
        isBargeIn: pending.isBargeIn,
      });
      pending.safetyTimer = setTimeout(() => {
        if (this.pendingInterviewerTurn === pending) {
          if (this.channelVadState.interviewer_loopback === 'silence') {
            this.flushPendingInterviewerTurn();
          } else {
            // Re-arm once cleanly if speech exceeded safety ceiling
            pending.safetyTimer = null;
            this.armPendingEndpointTimer(pending);
          }
        }
      }, delayMs + 4000);
    } else {
      this.armPendingEndpointTimer(pending);
    }

    this.emitState();
    return {
      role: 'question',
      speaker: 'INTERVIEWER',
      speakerConfidence: params.confidence,
      isAcousticEcho: false,
      isBargeIn: params.isBargeIn,
      isBackchannel: false,
      isUncertain: false,
      isAccumulating: true,
      transcriptState: 'STABLE',
      extractedQuestion: pending.correctedText,
      rawText: pending.rawText,
      triggered: false,
      ignoredReason: 'Accumulating multi-part interviewer turn (adaptive endpointing)',
      attribution: params.attribution,
      transcriptEvent: params.transcriptEvent,
    };
  }

  private armPendingEndpointTimer(pending: PendingInterviewerTurn): void {
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    const { delayMs } = this.computeAdaptiveSilenceDelayMs(pending.correctedText, {
      endReason: pending.lastEndReason,
      isBargeIn: pending.isBargeIn,
    });
    pending.timer = setTimeout(() => {
      if (this.pendingInterviewerTurn !== pending) return;
      if (
        pending.channel === 'interviewer_loopback' &&
        this.channelVadState.interviewer_loopback === 'speech'
      ) {
        return;
      }
      this.flushPendingInterviewerTurn();
    }, delayMs);
  }

  /**
   * Finalizes and dispatches the currently accumulated multi-part interviewer turn immediately.
   */
  flushPendingInterviewerTurn(): {
    question: string;
    rawQuestion: string;
    isBargeIn: boolean;
    triggered: boolean;
  } | null {
    const pending = this.pendingInterviewerTurn;
    if (!pending) return null;
    this.pendingInterviewerTurn = null;
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.safetyTimer) clearTimeout(pending.safetyTimer);

    if (this.candidateFinalizeTimer) {
      clearTimeout(this.candidateFinalizeTimer);
      this.candidateFinalizeTimer = null;
    }

    const question = pending.correctedText.trim();
    const rawQuestion = pending.rawText.trim();
    const avgConfidence = Number((pending.confidenceSum / Math.max(1, pending.segmentCount)).toFixed(2));

    if (!question || this.isLoopbackLeadIn(question)) {
      this.phase = this.activeSuggestion ? 'CANDIDATE_ANSWERING' : 'LISTENING';
      this.emitState();
      return { question, rawQuestion, isBargeIn: pending.isBargeIn, triggered: false };
    }

    // Finalize any open accumulating candidate response cleanly before starting the next interviewer question
    this.memory.finalizeActiveCandidateResponse(pending.isBargeIn ? 'interrupted' : 'finalized');

    const seqLabel = pending.mergedSeqs.length ? pending.mergedSeqs.join(',') : String(pending.segmentCount);
    console.log(
      `[TurnEngine:QUESTION_FINALIZED channel=${pending.channel} seqs=[${seqLabel}] parts=${pending.segmentCount} bargeIn=${pending.isBargeIn} chars=${question.length}]`
    );

    this.pushTranscript('question', question, pending.channel, 'INTERVIEWER', pending.isBargeIn);
    if (this.isPinned || this.isDuplicateRecentQuestion(question, Date.now())) {
      this.emitState();
      return { question, rawQuestion, isBargeIn: pending.isBargeIn, triggered: false };
    }

    this.dispatchQuestion(question, pending.isBargeIn, {
      rawQuestion,
      monoStartMs: pending.monoStartMs,
      monoEndMs: pending.monoEndMs,
      confidence: avgConfidence,
      channel: pending.channel,
    });
    return { question, rawQuestion, isBargeIn: pending.isBargeIn, triggered: true };
  }

  flushPendingCandidateResponse(): void {
    if (this.candidateFinalizeTimer) {
      clearTimeout(this.candidateFinalizeTimer);
      this.candidateFinalizeTimer = null;
    }
    const finalized = this.memory.finalizeActiveCandidateResponse('finalized');
    if (finalized) {
      console.log(
        `[TurnEngine:CANDIDATE_FINALIZED turn=${finalized.turn_id} segs=${finalized.source_segments?.length || 1} chars=${finalized.corrected_transcript.length}]`
      );
      this.emitState();
    }
  }

  private isLoopbackLeadIn(text: string): boolean {
    const clean = (text || '').trim();
    const words = clean.split(/\s+/).filter(Boolean);
    if (!clean || clean.includes('?') || words.length > 8) return false;
    if (
      /^(what|why|how|where|when|who|which|whose|can|could|would|will|do|did|have|are|is|tell|walk|explain|describe|give|elaborate|compare|design|implement)\b/i.test(
        clean
      )
    ) {
      return false;
    }
    return true;
  }

  private holdUncertainUtterance(text: string, rawText: string, nowMs: number): void {
    this.uncertainPendingText = this.uncertainPendingText
      ? `${this.uncertainPendingText} ${text}`.trim()
      : text;
    this.uncertainPendingRawText = this.uncertainPendingRawText
      ? `${this.uncertainPendingRawText} ${rawText}`.trim()
      : rawText;
    this.uncertainPendingAt = nowMs;
    if (this.uncertainTimer) clearTimeout(this.uncertainTimer);
    this.uncertainTimer = setTimeout(() => {
      this.uncertainPendingText = '';
      this.uncertainPendingRawText = '';
      this.uncertainTimer = null;
      this.emitState();
    }, 3000);
    this.emitState();
  }

  private clearUncertainBuffer(): void {
    this.uncertainPendingText = '';
    this.uncertainPendingRawText = '';
    this.uncertainPendingAt = 0;
    if (this.uncertainTimer) {
      clearTimeout(this.uncertainTimer);
      this.uncertainTimer = null;
    }
  }

  private appendCandidateSpeech(
    text: string,
    channel: 'microphone' | 'interviewer_loopback',
    meta?: {
      seq?: number;
      rawText?: string;
      monoStartMs?: number;
      monoEndMs?: number;
      confidence?: number;
      interrupted?: boolean;
    }
  ) {
    this.candidateSpokenBuffer = this.candidateSpokenBuffer
      ? deduplicateRollingBoundary(this.candidateSpokenBuffer, text).merged
      : text;
    if (this.candidateSpokenBuffer.length > 2500) {
      this.candidateSpokenBuffer = this.candidateSpokenBuffer.slice(-2500);
    }
    const record = this.memory.upsertCandidateResponseSegment(text, {
      seq: meta?.seq,
      rawText: meta?.rawText || text,
      channel,
      monoStartMs: meta?.monoStartMs,
      monoEndMs: meta?.monoEndMs,
      confidence: meta?.confidence,
      interrupted: meta?.interrupted,
    });
    if (this.endpointingConfig.enabled && !meta?.interrupted) {
      if (this.candidateFinalizeTimer) clearTimeout(this.candidateFinalizeTimer);
      const candHoldMs = this.endpointingConfig.candidateFinalizeSilenceMs ?? 9000;
      this.candidateFinalizeTimer = setTimeout(() => {
        this.candidateFinalizeTimer = null;
        this.flushPendingCandidateResponse();
      }, candHoldMs);
    }
    if (this.activeGlanceAnchors.length > 0) {
      this.coveredAnchors = computeAnchorCoverage(
        this.candidateSpokenBuffer,
        this.activeGlanceAnchors
      );
    }
    this.pushTranscript('answer', text, channel, 'CANDIDATE', false);
    return record;
  }

  private pushTranscript(
    type: 'question' | 'answer' | 'system',
    text: string,
    channel: string,
    speaker: SpeakerIdentity,
    isBargeIn: boolean
  ): void {
    this.transcriptLog.push({
      id: `turn_${Date.now()}_${this.transcriptLog.length + 1}`,
      type,
      text,
      channel,
      speaker,
      isBargeIn,
      timestamp: new Date().toISOString(),
    });
  }

  private isDuplicateRecentQuestion(question: string, nowMs: number): boolean {
    if (!this.lastDispatchedQuestion || nowMs - this.lastDispatchedAt >= 4000) {
      return false;
    }
    const norm = (s: string) =>
      s
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const prevNorm = norm(this.lastDispatchedQuestion);
    const curNorm = norm(question);
    if (!prevNorm || !curNorm) return false;
    if (prevNorm === curNorm) return true;
    const prevSet = new Set(prevNorm.split(' '));
    const curSet = new Set(curNorm.split(' '));
    let inter = 0;
    for (const w of curSet) {
      if (prevSet.has(w)) inter++;
    }
    const union = new Set([...prevSet, ...curSet]).size || 1;
    return inter / union >= 0.8;
  }

  private dispatchQuestion(
    question: string,
    isBargeIn: boolean,
    meta?: {
      rawQuestion?: string;
      monoStartMs?: number;
      monoEndMs?: number;
      confidence?: number;
      channel?: 'microphone' | 'interviewer_loopback' | 'typed';
    }
  ): void {
    this.lastDispatchedQuestion = question;
    this.lastDispatchedAt = Date.now();
    const prevQuestion = this.activeQuestion;
    const prevSpoken = this.candidateSpokenBuffer.trim();

    if (prevSpoken) {
      this.chatHistory.push({
        role: 'assistant',
        content: `[Candidate partial answer before interruption]: ${prevSpoken}`,
      });
      if (this.chatHistory.length > 20) {
        this.chatHistory = this.chatHistory.slice(-20);
      }
    }

    const gen = this.beginGeneration(question, undefined, {
      rawQuestion: meta?.rawQuestion || question,
      monoStartMs: meta?.monoStartMs,
      monoEndMs: meta?.monoEndMs,
      confidence: meta?.confidence,
      interruptionStatus: isBargeIn ? 'barge_in' : 'none',
      channel: meta?.channel || 'interviewer_loopback',
    });
    if (isBargeIn) {
      this.bargeInCount++;
      this.lastBargeInText = question;
      this.phase = 'BARGE_IN_DETECTED';
    } else {
      this.phase = 'INTERVIEWER_SPEAKING';
    }
    this.turnCount++;
    this.memory.resolveQuestion(question);
    this.emitState();

    const interruptionContext: InterruptionRecoveryContext | undefined = isBargeIn
      ? {
          previous_question: prevQuestion,
          candidate_partial_answer: prevSpoken,
          interruption_question: question,
          screen_sequence: this.activeScreenSequence,
          previous_generation_id: gen.previousGenerationId,
          new_generation_id: gen.generationId,
        }
      : undefined;

    this.onTriggerQuestion?.(question, {
      isBargeIn,
      rawQuestion: meta?.rawQuestion || question,
      candidateSpokenContext: prevSpoken,
      chatHistory: this.chatHistory.slice(-6),
      interviewMode: this.interviewMode,
      answerLengthMode: this.answerLengthMode,
      generationId: gen.generationId,
      previousGenerationId: gen.previousGenerationId,
      interruptionContext,
      memorySnapshot: this.memory.getSnapshot(),
      monoStartMs: meta?.monoStartMs,
      monoEndMs: meta?.monoEndMs,
      confidence: meta?.confidence,
    });
  }

  getSessionStats(): {
    totalQuestions: number;
    bargeInsHandled: number;
    anchorCoveragePercent: number;
    transcriptLog: Array<{
      id: string;
      type: 'question' | 'answer' | 'system';
      text: string;
      channel: string;
      speaker?: SpeakerIdentity;
      isBargeIn?: boolean;
      timestamp: string;
    }>;
  } {
    const curOffered = this.activeGlanceAnchors.length;
    const curCovered = this.coveredAnchors.filter(Boolean).length;
    const offered = this.totalAnchorsOffered + curOffered;
    const covered = this.totalAnchorsCovered + curCovered;
    const pct = offered > 0 ? Math.round((covered / offered) * 100) : 0;

    return {
      totalQuestions: this.turnCount,
      bargeInsHandled: this.bargeInCount,
      anchorCoveragePercent: pct,
      transcriptLog: [...this.transcriptLog],
    };
  }

  reset(): void {
    this.clearUncertainBuffer();
    if (this.candidateFinalizeTimer) {
      clearTimeout(this.candidateFinalizeTimer);
      this.candidateFinalizeTimer = null;
    }
    if (this.pendingInterviewerTurn) {
      if (this.pendingInterviewerTurn.timer) clearTimeout(this.pendingInterviewerTurn.timer);
      if (this.pendingInterviewerTurn.safetyTimer) clearTimeout(this.pendingInterviewerTurn.safetyTimer);
      this.pendingInterviewerTurn = null;
    }
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
    this.phase = 'LISTENING';
    this.isPinned = false;
    this.activeQuestion = '';
    this.activeRawQuestion = '';
    this.activeQuestionMonoStartMs = 0;
    this.activeQuestionMonoEndMs = 0;
    this.activeQuestionConfidence = 0.9;
    this.activeQuestionInterruption = 'none';
    this.activeSuggestion = '';
    this.activeGlanceAnchors = [];
    this.candidateSpokenBuffer = '';
    this.coveredAnchors = [];
    this.lastBargeInText = undefined;
    this.bargeInCount = 0;
    this.turnCount = 0;
    this.lastDispatchedQuestion = '';
    this.lastDispatchedAt = 0;
    this.genCounter = 0;
    this.currentGenerationId = '';
    this.previousGenerationId = '';
    this.totalAnchorsOffered = 0;
    this.totalAnchorsCovered = 0;
    this.lastQuality = undefined;
    this.lastSpeakerAttribution = undefined;
    this.channelVadState = { interviewer_loopback: 'silence', microphone: 'silence' };
    this.chatHistory = [];
    this.chatMessages = [];
    this.transcriptLog = [];
    this.speakerAttribution.reset();
    this.incrementalTranscript.reset();
    this.memory.reset();
    this.emitState();
  }

  dispose(): void {
    this.clearUncertainBuffer();
    if (this.candidateFinalizeTimer) {
      clearTimeout(this.candidateFinalizeTimer);
      this.candidateFinalizeTimer = null;
    }
    if (this.pendingInterviewerTurn) {
      if (this.pendingInterviewerTurn.timer) clearTimeout(this.pendingInterviewerTurn.timer);
      if (this.pendingInterviewerTurn.safetyTimer) clearTimeout(this.pendingInterviewerTurn.safetyTimer);
      this.pendingInterviewerTurn = null;
    }
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
  }
}
