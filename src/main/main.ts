/**
 * InterviewPilot — Electron Main Process Entry Point
 *
 * Responsibilities:
 * - Application lifecycle management (ready, quit, activate)
 * - IPC handler registration for all channels
 * - Service initialization (Ollama, Transcription, Storage, Capture)
 * - Window creation and management
 * - Global error handling
 */

import { app, BrowserWindow, ipcMain, dialog } from 'electron';
import fs from 'fs';
import path from 'path';
import { PDFParse } from 'pdf-parse';
import { createMainWindow } from './windows/mainWindow';
import { OllamaService } from './services/ollamaService';
import { GroqService } from './services/groqService';
import { groqKeyManager } from './services/groqKeyManager';
import { TranscriptionService, normalizeTechnicalTranscript } from './services/transcriptionService';
import { StorageService } from './services/storageService';
import { CaptureResearchService } from './services/captureResearchService';
import { KnowledgeService } from './services/knowledgeService';
import { ResponseCache } from './services/responseCache';
import { ContextBuilder } from './services/contextBuilder';
import { ScreenCaptureService } from './services/screenCaptureService';
import { ScreenContextService } from './services/screenContextService';
import { AdbBridgeService } from './services/adbBridgeService';
import { ClaimCheckService, classifyEvidenceSource } from './services/claimCheckService';
import { CodeSolverService } from './services/codeSolverService';
import { AudioLoopbackService } from './services/audioLoopbackService';
import { ConversationTurnManager } from './services/conversationTurnManager';
import {
  OrderedTranscriptionCoordinator,
  type OrderedCommitEntry,
} from './services/orderedTranscriptionCoordinator';
import { monotonicNowMs } from '../shared/monotonicClock';
import { AnswerQualityCoachService } from './services/answerQualityCoachService';
import { TelemetryService } from './services/telemetryService';
import { maskSettings, sanitizeSecrets } from './services/securityUtils';
import { MobileServer } from './services/mobileServer';
import { IPC_CHANNELS } from '../shared/types';
import type {
  AnswerLengthMode,
  AnswerPivotAction,
  CodingSolution,
  CompanionChatMessage,
  ConversationMemorySnapshot,
  GenerationMetrics,
  InterruptionRecoveryContext,
  InterviewMode,
  OllamaResponse,
  Profile,
  ProjectEntry,
  ScreenContextEnvelope,
  Session,
  SessionDebrief,
  Settings,
} from '../shared/types';

// Ensure Web Audio API and media streams run smoothly without user gesture in background/headless windows
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// ============================================================
// Application State
// ============================================================

let mainWindow: BrowserWindow | null = null;

// Singleton services — created once, configured on startup
const ollamaService = new OllamaService();
const groqService = new GroqService();
const transcriptionService = new TranscriptionService();
const storageService = new StorageService();
const captureResearchService = new CaptureResearchService();
const knowledgeService = new KnowledgeService(storageService.getDataDir());
const responseCache = new ResponseCache();
const contextBuilder = new ContextBuilder();
const screenCaptureService = new ScreenCaptureService();
const screenContextService = new ScreenContextService(screenCaptureService);
const adbBridgeService = new AdbBridgeService();
const claimCheckService = new ClaimCheckService();
const codeSolverService = new CodeSolverService();
const audioLoopbackService = new AudioLoopbackService();
const conversationTurnManager = new ConversationTurnManager({
  adaptiveEndpointing: { enabled: true },
  languageMode: 'en',
});
const answerQualityCoach = new AnswerQualityCoachService();
const telemetryService = new TelemetryService();
const countedFinalizedCandTurnIds = new Set<string>();
const mobileServer = new MobileServer();

interface AudioTranscribeMeta {
  seq?: number;
  startMs?: number;
  endMs?: number;
  monoStartMs?: number;
  monoEndMs?: number;
  rmsPeak?: number;
  deviceName?: string;
  endReason?: 'silence' | 'max_duration' | 'device_change' | 'shutdown';
}

interface PendingCommitPromise {
  resolve: (val: any) => void;
  reject: (err: Error) => void;
}

const pendingAsrResolvers = new Map<string, PendingCommitPromise>();

let lastMicChunkAt = 0;

function commitTranscribedSegment(
  entry: OrderedCommitEntry<Awaited<ReturnType<typeof transcriptionService.transcribe>>, AudioTranscribeMeta>
) {
  const resolverKey = `${entry.item.channel}:${entry.seq}`;
  const waiter = pendingAsrResolvers.get(resolverKey);
  pendingAsrResolvers.delete(resolverKey);

  if (entry.status !== 'ok' || !entry.result) {
    telemetryService.recordAsr(
      entry.error?.includes('local:') ? 'local' : 'cloud',
      entry.item.channel,
      entry.latencyMs,
      false
    );
    console.warn(
      `[ASR:${entry.item.channel}] seq=#${entry.seq} ${entry.status}: ${sanitizeSecrets(entry.error || 'skipped')}`
    );
    waiter?.resolve(null);
    return null;
  }

  const result = entry.result;
  const asrSource: 'cloud' | 'local' = result.modelUsed?.startsWith('local:') ? 'local' : 'cloud';
  telemetryService.recordAsr(asrSource, entry.item.channel, entry.latencyMs, true);

  if (!result.text) {
    waiter?.resolve(result);
    return result;
  }

  const channel = entry.item.channel;
  const audioMeta = entry.item.meta;
  const nowMs = entry.item.capturedEndMs ?? audioMeta?.endMs ?? Date.now();
  const isRollingContinuation =
    channel === 'microphone' && lastMicChunkAt > 0 && nowMs - lastMicChunkAt < 6500;
  if (channel === 'microphone') {
    lastMicChunkAt = nowMs;
  }

  const decision = conversationTurnManager.ingestUtterance(result.text, channel, {
    seq: entry.seq,
    rawText: result.rawText || result.text,
    startMs: entry.item.capturedStartMs ?? audioMeta?.startMs ?? nowMs - 1000,
    endMs: nowMs,
    monoStartMs: entry.item.monoStartMs,
    monoEndMs: entry.item.monoEndMs,
    rmsPeak: entry.item.rmsPeak ?? audioMeta?.rmsPeak,
    deviceName: entry.item.deviceName ?? audioMeta?.deviceName,
    endReason: entry.item.endReason ?? audioMeta?.endReason,
    micAudioBuffer: channel === 'microphone' ? entry.item.buffer : undefined,
    isRollingContinuation,
    language: result.language,
  });

  telemetryService.recordDecision(channel, {
    speaker: decision.speaker,
    isAcousticEcho: decision.isAcousticEcho,
    isBackchannel: decision.isBackchannel,
  });

  const debugTranscripts = process.env.DEBUG_AUDIO_TRANSCRIPTS === '1';
  const textNote = debugTranscripts ? `"${result.text.slice(0, 45)}..." ` : '';
  console.log(
    `[TurnEngine:${channel} seq=#${entry.seq}] ${textNote}lat=${entry.latencyMs}ms -> speaker=${decision.speaker}(${decision.speakerConfidence}) state=${decision.transcriptState} bargeIn=${decision.isBargeIn} echo=${decision.isAcousticEcho} accum=${Boolean(decision.isAccumulating)}`
  );

  if (decision.role === 'filler') {
    const out = {
      ...result,
      role: 'filler' as const,
      speaker: decision.speaker,
      speakerConfidence: decision.speakerConfidence,
      isAcousticEcho: decision.isAcousticEcho,
      isBargeIn: false,
      isBackchannel: decision.isBackchannel,
      channel,
      transcriptState: decision.transcriptState,
      handledByServer: true,
    };
    waiter?.resolve(out);
    return out;
  }

  if (decision.role === 'answer') {
    const snap = conversationTurnManager.getSnapshot();
    const qEval = answerQualityCoach.evaluateSpokenAnswer({
      question: snap.activeQuestion,
      spokenAnswer: snap.candidateSpokenBuffer || result.text,
    });
    conversationTurnManager.recordQualityEvaluation(qEval);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('quality:update', qEval);
    }
    mobileServer.broadcast({ type: 'quality_coach_update', payload: qEval });
  }

  const displayText = decision.extractedQuestion || result.text;
  const payload = {
    id: `tr_${Date.now()}_s${entry.seq}`,
    type: decision.role,
    text: displayText,
    channel,
    speaker: decision.speaker,
    speakerConfidence: decision.speakerConfidence,
    isBargeIn: decision.isBargeIn,
    transcriptState: decision.transcriptState,
    timestamp: new Date().toISOString(),
  };

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IPC_CHANNELS.TRANSCRIPTION_UPDATE, {
      ...result,
      text: displayText,
      role: decision.role,
      speaker: decision.speaker,
      speakerConfidence: decision.speakerConfidence,
      isBargeIn: decision.isBargeIn,
      channel,
      transcriptState: decision.transcriptState,
      handledByServer: true,
    });
  }
  mobileServer.broadcast({
    type: 'transcript_update',
    payload,
  });

  const finalOut = {
    ...result,
    text: displayText,
    role: decision.role,
    speaker: decision.speaker,
    speakerConfidence: decision.speakerConfidence,
    isAcousticEcho: decision.isAcousticEcho,
    isBargeIn: decision.isBargeIn,
    isBackchannel: decision.isBackchannel,
    extractedQuestion: decision.extractedQuestion,
    channel,
    transcriptState: decision.transcriptState,
    handledByServer: true,
  };
  waiter?.resolve(finalOut);
  return finalOut;
}

const loopbackAsrCoordinator = new OrderedTranscriptionCoordinator<
  Awaited<ReturnType<typeof transcriptionService.transcribe>>,
  AudioTranscribeMeta
>({
  channel: 'interviewer_loopback',
  maxInFlight: 3,
  maxPending: 8,
  maxReorderHoldMs: 15_000,
  transcribeFn: (item) => transcriptionService.transcribe(item.buffer),
  onCommit: (entry) => {
    commitTranscribedSegment(entry);
  },
  onDrop: (dropped) => {
    telemetryService.recordAsr('cloud', 'interviewer_loopback', 0, false);
    const key = `interviewer_loopback:${dropped.seq}`;
    const waiter = pendingAsrResolvers.get(key);
    if (waiter) {
      pendingAsrResolvers.delete(key);
      waiter.resolve(null);
    }
  },
});

const micAsrCoordinator = new OrderedTranscriptionCoordinator<
  Awaited<ReturnType<typeof transcriptionService.transcribe>>,
  AudioTranscribeMeta
>({
  channel: 'microphone',
  maxInFlight: 3,
  maxPending: 8,
  maxReorderHoldMs: 15_000,
  transcribeFn: (item) => transcriptionService.transcribe(item.buffer),
  onCommit: (entry) => {
    commitTranscribedSegment(entry);
  },
  onDrop: (dropped) => {
    telemetryService.recordAsr('cloud', 'microphone', 0, false);
    const key = `microphone:${dropped.seq}`;
    const waiter = pendingAsrResolvers.get(key);
    if (waiter) {
      pendingAsrResolvers.delete(key);
      waiter.resolve(null);
    }
  },
});

/** Returns the active AI service based on user settings */
async function getActiveAIService() {
  const settings = await storageService.getSettings();
  if (settings.aiProvider === 'groq' && (settings.groqApiKey || groqKeyManager.getKeyCount() > 0)) {
    return { service: groqService, provider: 'groq' as const };
  }
  return { service: ollamaService, provider: 'ollama' as const };
}

function isScreenDeicticQuestion(prompt: string): boolean {
  return /\b(on (my |the )?screen|this (problem|question|code|error|bug|diagram|function|line)|line \d+|what is this asking|solve this|optimize this|debug this|fix this|time complexity of this|explain this diagram|current code)\b/i.test(
    prompt
  );
}

async function handleAudioTranscribe(
  buffer: Buffer,
  channel: 'microphone' | 'interviewer_loopback' = 'microphone',
  audioMeta?: AudioTranscribeMeta
) {
  const coordinator =
    channel === 'interviewer_loopback' ? loopbackAsrCoordinator : micAsrCoordinator;
  const monoEndMs = audioMeta?.monoEndMs ?? monotonicNowMs();
  const durGuess =
    audioMeta?.startMs && audioMeta?.endMs ? Math.max(200, audioMeta.endMs - audioMeta.startMs) : 1000;
  const monoStartMs = audioMeta?.monoStartMs ?? Math.max(0, monoEndMs - durGuess);

  return new Promise<any>((resolve, reject) => {
    const { seq } = coordinator.enqueue({
      seq: audioMeta?.seq,
      channel,
      buffer,
      monoStartMs,
      monoEndMs,
      capturedStartMs: audioMeta?.startMs,
      capturedEndMs: audioMeta?.endMs,
      rmsPeak: audioMeta?.rmsPeak,
      deviceName: audioMeta?.deviceName,
      endReason: audioMeta?.endReason,
      meta: audioMeta,
    });
    pendingAsrResolvers.set(`${channel}:${seq}`, { resolve, reject });
  });
}

async function handleCoachQuestion(
  prompt: string,
  contextOverride?: string,
  chatHistory?: any[],
  options?: {
    includeScreen?: boolean;
    forceFreshScreen?: boolean;
    interviewMode?: InterviewMode;
    pivotAction?: AnswerPivotAction;
    answerLengthMode?: AnswerLengthMode;
    interruptionContext?: InterruptionRecoveryContext;
    memorySnapshot?: ConversationMemorySnapshot;
    generationId?: string;
    candidateSpokenContext?: string;
    isBargeIn?: boolean;
    source?: CompanionChatMessage['source'];
    monoStartMs?: number;
    monoEndMs?: number;
  }
): Promise<OllamaResponse> {
  const gen = conversationTurnManager.beginGeneration(prompt, options?.generationId);
  const { generationId, signal } = gen;
  const totalStartTime = Date.now();
  const promptSource: CompanionChatMessage['source'] = options?.isBargeIn
    ? 'voice_bargein'
    : options?.pivotAction
    ? 'pivot'
    : options?.source || 'typed';

  // Unify stored conversation turns + client-provided history (retain up to 6 full Q&A turns)
  const storedHistory = conversationTurnManager.getChatHistory(16);
  const incomingHistory = Array.isArray(chatHistory) ? chatHistory : [];
  const mergedHistory: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const item of [...storedHistory, ...incomingHistory]) {
    if (!item || (item.role !== 'user' && item.role !== 'assistant') || !item.content) continue;
    const prev = mergedHistory[mergedHistory.length - 1];
    if (prev && prev.role === item.role && prev.content === item.content) continue;
    mergedHistory.push({ role: item.role, content: String(item.content) });
  }
  const prunedHistory = mergedHistory.slice(-12);

  if (options?.pivotAction !== 'shorter' && options?.pivotAction !== 'deeper' && options?.pivotAction !== 'star' && options?.pivotAction !== 'followups') {
    conversationTurnManager.upsertChatMessage({
      id: `u_${generationId}`,
      role: 'user',
      text: prompt.trim(),
      timestamp: new Date().toISOString(),
      source: promptSource,
      generationId,
    });
  }

  const needsScreen =
    Boolean(options?.includeScreen) ||
    Boolean(options?.forceFreshScreen) ||
    isScreenDeicticQuestion(prompt);

  if (
    !needsScreen &&
    !options?.pivotAction &&
    !options?.isBargeIn &&
    mergedHistory.length === 0
  ) {
    const cached = responseCache.get(prompt);
    if (cached && conversationTurnManager.isActiveGeneration(generationId)) {
      telemetryService.recordLlmLatency(Date.now() - totalStartTime);
      const stamped: OllamaResponse = { ...cached.response, generationId };
      conversationTurnManager.markAnswerReady(
        prompt,
        stamped.response,
        stamped.glanceAnchors || [],
        generationId,
        stamped.likelyFollowUps
      );
      conversationTurnManager.upsertChatMessage({
        id: `a_${generationId}`,
        role: 'assistant',
        text: stamped.response,
        timestamp: new Date().toISOString(),
        generationId,
        glanceAnchors: stamped.glanceAnchors,
        deepDetails: stamped.deepDetails,
        likelyFollowUps: stamped.likelyFollowUps,
        targetLength: stamped.answerLengthUsed,
        screenSeqUsed: stamped.screenSeqUsed,
        screenWindowTitle: stamped.screenWindowTitle,
        evidenceSources: stamped.evidenceSources,
      });
      return stamped;
    }
  }

  let screenEnvelope: ScreenContextEnvelope | null = null;
  let screenContextText: string | undefined;

  const syncedScreen = screenContextService.getEnvelopeForTimeWindow(
    options?.monoStartMs,
    options?.monoEndMs,
    { maxAgeMs: 15_000 }
  );

  if (needsScreen) {
    const isStale = Boolean(options?.forceFreshScreen) || !syncedScreen.isFresh || !syncedScreen.envelope;
    screenEnvelope = isStale
      ? await screenContextService.captureAndExtract('question_forced', true)
      : syncedScreen.envelope;
    if (screenEnvelope) {
      conversationTurnManager.setScreenSequence(screenEnvelope.sequence_id);
      screenContextText = codeSolverService.formatEnvelopeForSolver(screenEnvelope).contextBlock;
    }
  }

  if (!conversationTurnManager.isActiveGeneration(generationId) || signal.aborted) {
    throw new Error(`Generation aborted (${generationId})`);
  }

  // Strictly reject stale passive OCR (>15s old) from biasing domain detection or overriding fresh audio
  const passiveSync = syncedScreen.isFresh ? syncedScreen : screenContextService.getEnvelopeForTimeWindow(undefined, undefined, { maxAgeMs: 15_000 });
  const reconciledPassive = contextBuilder.reconcileAudioAndScreenContext(
    prompt,
    passiveSync.envelope,
    passiveSync.isFresh
  );
  const passiveScreenHint = reconciledPassive.effectiveScreenText || '';
  if (passiveSync.isFresh && reconciledPassive.screenSeqUsed) {
    conversationTurnManager.setScreenSequence(reconciledPassive.screenSeqUsed);
  }
  const ambientScreenContextText =
    !screenContextText && passiveSync.isFresh && passiveScreenHint
      ? passiveScreenHint.slice(0, 750)
      : undefined;

  const profile = await storageService.getProfile();
  const retrievalStartTime = Date.now();
  const normalizedPrompt = normalizeTechnicalTranscript(prompt).correctedTranscript || prompt;
  if (!options?.memorySnapshot) {
    conversationTurnManager.memory.resolveQuestion(normalizedPrompt);
  }
  const memSnap = options?.memorySnapshot || conversationTurnManager.memory.getSnapshot();
  const { searchQuery, activeTopic, isFollowUp } = contextBuilder.resolveQueryWithHistory(
    normalizedPrompt,
    mergedHistory,
    memSnap
  );
  const effectiveProject = activeTopic || '';
  const effectiveMemorySnap = effectiveProject
    ? memSnap
    : { ...memSnap, activeProject: '', activeTopic: '' };
  const activeDomain = contextBuilder.detectDomain(searchQuery, {
    activeTopic: effectiveProject || undefined,
    screenContextText: screenContextText || passiveScreenHint,
    targetRole: profile.targetJob?.title,
  });
  const matches = await knowledgeService.search(searchQuery, 5, {
    domain: activeDomain,
    activeProject: effectiveProject || undefined,
  });
  const intent = contextBuilder.detectIntent(normalizedPrompt, profile);
  const { contextString, chunksCount } = contextBuilder.buildContext(
    normalizedPrompt,
    intent,
    profile,
    matches,
    activeTopic,
    isFollowUp,
    activeDomain
  );
  const retrievalTimeMs = Date.now() - retrievalStartTime;

  if (!conversationTurnManager.isActiveGeneration(generationId) || signal.aborted) {
    throw new Error(`Generation aborted (${generationId})`);
  }

  const settings = await storageService.getSettings();
  const { provider } = await getActiveAIService();
  const generationStartTime = Date.now();

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('ollama:start', {
      prompt,
      source: promptSource,
      generationId,
      screenSeqUsed: screenEnvelope?.sequence_id,
    });
  }
  mobileServer.broadcast({
    type: 'coach_start',
    payload: { prompt, source: promptSource, generationId, screenSeqUsed: screenEnvelope?.sequence_id },
  });

  const emitChunk = (chunk: string) => {
    if (!conversationTurnManager.isActiveGeneration(generationId) || signal.aborted) {
      return;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC_CHANNELS.OLLAMA_STREAM, chunk);
    }
    mobileServer.broadcast({ type: 'coach_stream', payload: { chunk, generationId } });
  };

  let rawResponse: OllamaResponse;
  if (provider === 'groq') {
    rawResponse = await groqService.generateResponse(
      normalizedPrompt,
      contextOverride || contextString,
      profile,
      emitChunk,
      settings.answerMode,
      prunedHistory,
      {
        screenContextText,
        passiveScreenContextText: ambientScreenContextText,
        signal,
        interviewMode: options?.interviewMode || conversationTurnManager.getSnapshot().interviewMode,
        pivotAction: options?.pivotAction,
        answerLengthMode:
          options?.answerLengthMode || conversationTurnManager.getSnapshot().answerLengthMode,
        interruptionContext: options?.interruptionContext,
        memorySnapshot: effectiveMemorySnap,
        generationId,
        candidateSpokenContext: options?.candidateSpokenContext,
        isBargeIn: options?.isBargeIn,
        interviewDomain: activeDomain,
        activeProject: effectiveProject,
      }
    );
  } else {
    const mergedContext = screenContextText
      ? `${contextOverride || contextString}\n\n${screenContextText}`
      : contextOverride || contextString;
    rawResponse = await ollamaService.generateResponse(
      prompt,
      mergedContext,
      profile,
      emitChunk,
      settings.answerMode,
      prunedHistory
    );
  }

  if (!conversationTurnManager.isActiveGeneration(generationId) || signal.aborted) {
    throw new Error(`Generation aborted before commit (${generationId})`);
  }

  const generationTimeMs = Date.now() - generationStartTime;
  const totalTimeMs = Date.now() - totalStartTime;
  telemetryService.recordLlmLatency(totalTimeMs);
  const metrics: GenerationMetrics = {
    promptSize: contextString.length + (screenContextText?.length || 0),
    retrievedChunksCount: chunksCount,
    retrievalTimeMs,
    generationTimeMs,
    totalTimeMs,
    cacheHit: false,
  };

  const taggedEvidence = matches.slice(0, 4).map((m) => {
    const secTitle = m.meta?.section || m.meta?.name;
    const cls = classifyEvidenceSource(m.source, secTitle);
    return {
      id: m.id,
      source: m.source,
      sectionTitle: secTitle,
      factStatus: m.meta?.factStatus,
      evidenceCategory: cls.evidenceCategory,
      ownershipBoundary: cls.ownershipBoundary,
      excerpt: m.content.slice(0, 180),
    };
  });

  const finalResponse: OllamaResponse = {
    ...rawResponse,
    generationId,
    metrics,
    screenSeqUsed: screenEnvelope?.sequence_id,
    screenCapturedAt: screenEnvelope?.captured_at,
    screenshotId: screenEnvelope?.screenshot.screenshot_id,
    screenWindowTitle: screenEnvelope?.active_window.title,
    evidenceSources: taggedEvidence,
  };

  const committed = conversationTurnManager.markAnswerReady(
    prompt,
    finalResponse.response,
    finalResponse.glanceAnchors || [],
    generationId,
    finalResponse.likelyFollowUps
  );
  if (!committed) {
    return finalResponse;
  }

  conversationTurnManager.upsertChatMessage({
    id: `a_${generationId}`,
    role: 'assistant',
    text: finalResponse.response,
    timestamp: new Date().toISOString(),
    source: promptSource,
    generationId,
    glanceAnchors: finalResponse.glanceAnchors,
    deepDetails: finalResponse.deepDetails,
    likelyFollowUps: finalResponse.likelyFollowUps,
    targetLength: finalResponse.answerLengthUsed,
    screenSeqUsed: finalResponse.screenSeqUsed,
    screenWindowTitle: finalResponse.screenWindowTitle,
    evidenceSources: finalResponse.evidenceSources,
  });

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('ollama:done', finalResponse);
  }
  mobileServer.broadcast({ type: 'coach_done', payload: finalResponse });

  if (!needsScreen && !options?.pivotAction && !options?.isBargeIn) {
    responseCache.set(prompt, finalResponse);
  }

  const checkingPayload = {
    overallStatus: 'CHECKING' as const,
    summaryBadge: '⏳ Checking claims...',
    notes: [],
    checkedBy: 'none' as const,
    checkedAt: new Date().toISOString(),
    generationId,
  };
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IPC_CHANNELS.CLAIM_CHECK_RESULT, checkingPayload);
  }
  mobileServer.broadcast({ type: 'claim_check_result', payload: checkingPayload });

  // Non-blocking async Claim Verification (guarded by active generationId!)
  void claimCheckService
    .verify(prompt, finalResponse.response, contextString, {
      generationId,
      evidenceSources: taggedEvidence,
    })
    .then((claimRes) => {
      if (!conversationTurnManager.isActiveGeneration(generationId)) return;
      conversationTurnManager.attachClaimCheck(generationId, claimRes);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_CHANNELS.CLAIM_CHECK_RESULT, claimRes);
      }
      mobileServer.broadcast({ type: 'claim_check_result', payload: claimRes });
    })
    .catch((err: any) => {
      if (!conversationTurnManager.isActiveGeneration(generationId)) return;
      const unverifiedPayload = {
        overallStatus: 'UNVERIFIED' as const,
        summaryBadge: '⚪ Unverified (Check Failed)',
        notes: [sanitizeSecrets(err?.message || String(err))],
        checkedBy: 'deterministic_rules' as const,
        checkedAt: new Date().toISOString(),
        generationId,
      };
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_CHANNELS.CLAIM_CHECK_RESULT, unverifiedPayload);
      }
      mobileServer.broadcast({ type: 'claim_check_result', payload: unverifiedPayload });
    });

  return finalResponse;
}

async function handleSolveScreen(
  language = 'python',
  customPrompt?: string
): Promise<CodingSolution> {
  mobileServer.broadcast({
    type: 'coding_status',
    payload: { status: 'analyzing', message: 'Capturing fresh laptop screen & running WinRT OCR...' },
  });

  const envelope = await screenContextService.captureAndExtract('question_forced', true);
  const solution = await codeSolverService.solveFromEnvelope(
    envelope,
    language,
    customPrompt,
    (chunk) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_CHANNELS.CODING_STREAM, chunk);
      }
      mobileServer.broadcast({ type: 'coding_stream', payload: chunk });
    }
  );

  const codingUserText = customPrompt?.trim()
    ? `${customPrompt.trim()} (${language})`
    : `Solve coding problem on screen (${language})`;
  const codingSummary =
    solution.spokenPitch ||
    `Solved ${solution.problemTitle || 'coding problem'} (${solution.timeComplexity}, ${solution.spaceComplexity}).`;
  const codingMsgId = `code_${Date.now()}`;
  conversationTurnManager.upsertChatMessage({
    id: `u_${codingMsgId}`,
    role: 'user',
    text: codingUserText,
    timestamp: new Date().toISOString(),
    source: 'coding',
    screenSeqUsed: solution.screenSeqUsed,
  });
  conversationTurnManager.upsertChatMessage({
    id: `a_${codingMsgId}`,
    role: 'assistant',
    text: codingSummary,
    timestamp: new Date().toISOString(),
    source: 'coding',
    screenSeqUsed: solution.screenSeqUsed,
    codingSolution: solution,
  });
  conversationTurnManager.appendHistoryTurn(
    codingUserText,
    `${codingSummary}\nCode:\n${(solution.code || '').slice(0, 700)}`
  );

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(IPC_CHANNELS.CODING_RESPONSE, solution);
  }
  mobileServer.broadcast({ type: 'coding_done', payload: solution });
  return solution;
}

async function handlePivotAnswer(action: AnswerPivotAction): Promise<OllamaResponse> {
  const { question, answer, chatHistory, interviewMode } =
    conversationTurnManager.getLastQuestionAndAnswer();
  const targetQ = question || 'Summarize my last point cleanly.';
  const ctxHint = answer ? `[Previous Draft Answer]:\n${answer.slice(0, 1200)}` : undefined;
  return handleCoachQuestion(targetQ, ctxHint, chatHistory, {
    interviewMode,
    pivotAction: action,
  });
}

async function handleGenerateSessionSummary(): Promise<SessionDebrief> {
  const stats = conversationTurnManager.getSessionStats();
  const snap = conversationTurnManager.getSnapshot();
  const sessionId = screenContextService.getSessionId();
  const qCoach =
    conversationTurnManager.getLatestQuality() ||
    (snap.candidateSpokenBuffer
      ? answerQualityCoach.evaluateSpokenAnswer({
          question: snap.activeQuestion,
          spokenAnswer: snap.candidateSpokenBuffer,
        })
      : undefined);

  const debrief = await groqService.generateSessionDebrief({
    sessionId,
    totalQuestions: stats.totalQuestions,
    bargeInsHandled: stats.bargeInsHandled,
    anchorCoveragePercent: stats.anchorCoveragePercent,
    qualityCoach: qCoach,
    transcriptLog: stats.transcriptLog,
  });

  if (stats.transcriptLog.length > 0) {
    const sessionRecord: Session = {
      id: sessionId,
      startTime: stats.transcriptLog[0]?.timestamp || new Date().toISOString(),
      endTime: new Date().toISOString(),
      transcript: stats.transcriptLog.map((t) => ({
        id: t.id,
        type: t.type,
        text: t.text,
        timestamp: t.timestamp,
      })),
      suggestions: [debrief.summary],
    };
    await storageService.saveSession(sessionRecord).catch(() => {});
  }

  return debrief;
}

// ============================================================
// IPC Handler Registration
// ============================================================

function registerIpcHandlers(): void {
  // --- Audio Handlers ---
  // Recording is driven by the renderer's Web Audio API.
  // These handlers coordinate with the main process services.

  ipcMain.handle(IPC_CHANNELS.AUDIO_START, async (_event, deviceId?: string) => {
    try {
      console.log(`[Audio] Recording started${deviceId ? ` on device: ${deviceId}` : ''}`);
      return { success: true };
    } catch (error) {
      console.error('[Audio] Start failed:', error);
      return { success: false, error: String(error) };
    }
  });

  ipcMain.handle(IPC_CHANNELS.AUDIO_STOP, async () => {
    try {
      console.log('[Audio] Recording stopped');
      return { success: true };
    } catch (error) {
      console.error('[Audio] Stop failed:', error);
      return { success: false, error: String(error) };
    }
  });

  ipcMain.on(IPC_CHANNELS.AUDIO_LEVEL, (_event, level: number) => {
    mobileServer.broadcast({ type: 'audio_level', payload: level });
  });

  ipcMain.on('audio:vad_state', (_event, state: string) => {
    const mapped = state === 'speaking' ? 'speech' : 'silence';
    conversationTurnManager.notifyChannelVad('microphone', mapped, monotonicNowMs());
    mobileServer.broadcast({ type: 'vad_state', payload: { state } });
  });

  ipcMain.handle(
    IPC_CHANNELS.AUDIO_CHUNK,
    async (_event, chunk: ArrayBuffer, chunkMeta?: AudioTranscribeMeta) => {
      try {
        return await handleAudioTranscribe(Buffer.from(chunk), 'microphone', chunkMeta);
      } catch (error) {
        console.error('[Transcription] Failed:', error);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IPC_CHANNELS.TRANSCRIPTION_ERROR, String(error));
        }
        return null;
      }
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.OLLAMA_GENERATE,
    async (
      _event,
      prompt: string,
      contextOverride?: string,
      chatHistory?: any[],
      options?: { includeScreen?: boolean; forceFreshScreen?: boolean }
    ) => {
      try {
        return await handleCoachQuestion(prompt, contextOverride, chatHistory, options);
      } catch (error) {
        console.error('[AI Coach] Generation failed:', error);
        throw error;
      }
    }
  );

  ipcMain.handle(IPC_CHANNELS.OLLAMA_HEALTH, async () => {
    const { service } = await getActiveAIService();
    return service.healthCheck();
  });

  // --- Profile Handlers ---

  ipcMain.handle(IPC_CHANNELS.PROFILE_GET, async () => {
    return storageService.getProfile();
  });

  ipcMain.handle(IPC_CHANNELS.PROFILE_SAVE, async (_event, profile: Profile) => {
    try {
      await storageService.saveProfile(profile);
      await knowledgeService.syncProfile(profile);
      return { success: true };
    } catch (e: any) {
      console.error('[Profile] Save failed:', e);
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle(IPC_CHANNELS.PROFILE_PARSE_PDF, async () => {
    if (!mainWindow) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Select Resume (PDF)',
      filters: [{ name: 'PDF Documents', extensions: ['pdf'] }],
      properties: ['openFile'],
    });

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }

    try {
      const dataBuffer = fs.readFileSync(result.filePaths[0]);
      const parser = new PDFParse({ data: new Uint8Array(dataBuffer) });
      const textResult = await parser.getText();
      await parser.destroy();

      const rawText = textResult.text;
      const settings = await storageService.getSettings();
      console.log('[Resume Parse] Structuring resume via Ollama...');
      const parsedData = await parseResumeOrLinkedInText(rawText, false, settings);

      const currentProfile = await storageService.getProfile();
      const updatedProfile = mergeProfileData(currentProfile, parsedData);
      updatedProfile.fullResumeText = rawText;

      await storageService.saveProfile(updatedProfile);
      await knowledgeService.syncProfile(updatedProfile);

      return updatedProfile;
    } catch (error) {
      console.error('[PDF Parse Error]', error);
      return null;
    }
  });

  ipcMain.handle(IPC_CHANNELS.PROFILE_PARSE_LINKEDIN_PDF, async () => {
    if (!mainWindow) return null;
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Select LinkedIn Export (PDF)',
      filters: [{ name: 'PDF Documents', extensions: ['pdf'] }],
      properties: ['openFile'],
    });

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }

    try {
      const dataBuffer = fs.readFileSync(result.filePaths[0]);
      const parser = new PDFParse({ data: new Uint8Array(dataBuffer) });
      const textResult = await parser.getText();
      await parser.destroy();

      const rawText = textResult.text;
      const settings = await storageService.getSettings();
      console.log('[LinkedIn Parse] Structuring LinkedIn PDF via Ollama...');
      const parsedData = await parseResumeOrLinkedInText(rawText, true, settings);

      const currentProfile = await storageService.getProfile();
      const updatedProfile = mergeProfileData(currentProfile, parsedData);
      updatedProfile.linkedinText = rawText;

      await storageService.saveProfile(updatedProfile);
      await knowledgeService.syncProfile(updatedProfile);

      return updatedProfile;
    } catch (error) {
      console.error('[LinkedIn PDF Parse Error]', error);
      return null;
    }
  });

  ipcMain.handle(IPC_CHANNELS.GITHUB_SYNC, async (_event, username: string) => {
    try {
      console.log(`[GitHub Sync] Starting for user: ${username}`);
      const settings = await storageService.getSettings();
      
      const reposResponse = await fetch(`https://api.github.com/users/${username}/repos?per_page=100`, {
        headers: { 'User-Agent': 'InterviewPilot' }
      });

      if (!reposResponse.ok) {
        throw new Error(`GitHub user not found or API error: ${reposResponse.status}`);
      }

      const repos = await reposResponse.json() as any[];
      const profile = await storageService.getProfile();
      profile.githubUsername = username;

      const newProjects: ProjectEntry[] = [];

      // Sort repos by pushed_at descending (most recent first)
      const sortedRepos = [...repos].sort((a, b) => {
        const timeA = new Date(a.pushed_at || a.updated_at || 0).getTime();
        const timeB = new Date(b.pushed_at || b.updated_at || 0).getTime();
        return timeB - timeA;
      });

      let count = 0;
      for (const repo of sortedRepos) {
        if (repo.fork) continue;

        const lang = repo.language || '';
        const topics = repo.topics || [];

        // Only parse the README with Ollama for the top 5 most recently active repositories to prevent timeout errors
        if (count < 5) {
          let readmeContent = '';
          try {
            const readmeRes = await fetch(`https://raw.githubusercontent.com/${username}/${repo.name}/main/README.md`);
            if (readmeRes.ok) {
              readmeContent = await readmeRes.text();
            } else {
              const readmeResMaster = await fetch(`https://raw.githubusercontent.com/${username}/${repo.name}/master/README.md`);
              if (readmeResMaster.ok) {
                readmeContent = await readmeResMaster.text();
              }
            }
          } catch (e) {
            // ignore readme fetch error
          }

          console.log(`[GitHub Sync] Syncing and AI-parsing repo: ${repo.name}`);
          const parsedRepo = await parseGitHubRepo(repo.name, repo.description || '', lang, topics, readmeContent, settings);
          count++;

          newProjects.push({
            name: parsedRepo.name || repo.name,
            description: parsedRepo.description || repo.description || '',
            problemSolved: parsedRepo.problemSolved || '',
            architecture: parsedRepo.architecture || '',
            technologies: parsedRepo.technologies || [lang, ...topics].filter(Boolean),
            challenges: parsedRepo.challenges || '',
            solutions: parsedRepo.solutions || '',
            lessonsLearned: parsedRepo.lessonsLearned || '',
            futureImprovements: parsedRepo.futureImprovements || '',
            repoLink: repo.html_url,
            demoLink: parsedRepo.demoLink || repo.homepage || '',
            githubSource: true
          });
        } else {
          // Fast metadata sync for older repositories
          console.log(`[GitHub Sync] Metadata-only sync for repo: ${repo.name}`);
          newProjects.push({
            name: repo.name,
            description: repo.description || '',
            problemSolved: repo.description || '',
            architecture: '',
            technologies: [lang, ...topics].filter(Boolean),
            challenges: '',
            solutions: '',
            lessonsLearned: '',
            futureImprovements: '',
            repoLink: repo.html_url,
            demoLink: repo.homepage || '',
            githubSource: true
          });
        }
      }

      if (!profile.projects) profile.projects = [];
      newProjects.forEach((newProj) => {
        const idx = profile.projects.findIndex(p => p.name.toLowerCase() === newProj.name.toLowerCase());
        if (idx === -1) {
          profile.projects.push(newProj);
        } else {
          profile.projects[idx] = {
            ...newProj,
            ...profile.projects[idx],
            repoLink: newProj.repoLink
          };
        }
      });

      await storageService.saveProfile(profile);
      await knowledgeService.syncProfile(profile);

      return { success: true };
    } catch (error: any) {
      console.error('[GitHub Sync] Sync failed:', error);
      return { success: false, error: error.message || String(error) };
    }
  });

  // --- Settings Handlers ---

  ipcMain.handle(IPC_CHANNELS.SETTINGS_GET, async () => {
    return maskSettings(await storageService.getSettings());
  });

  ipcMain.handle(IPC_CHANNELS.SETTINGS_UPDATE, async (_event, settings: Partial<Settings>) => {
    try {
      const current = await storageService.getSettings();
      const incoming = { ...settings };
      if (typeof incoming.groqApiKey === 'string' && incoming.groqApiKey.includes('••••')) {
        delete incoming.groqApiKey;
      }
      if (typeof incoming.geminiApiKey === 'string' && incoming.geminiApiKey.includes('••••')) {
        delete incoming.geminiApiKey;
      }
      const updated: Settings = { ...current, ...incoming };
      await storageService.saveSettings(updated);

      ollamaService.configure(updated);
      groqService.configure(updated);
      codeSolverService.configure(updated);
      screenContextService.configure(updated);
      transcriptionService.configure(updated);
      knowledgeService.configure(updated);
      audioLoopbackService.configure(updated.pythonPath);
      conversationTurnManager.configure({
        adaptiveEndpointing: updated.endpointing,
        languageMode: updated.transcriptionLanguageMode || 'en',
      });

      if (settings.contentProtection !== undefined && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setContentProtection(settings.contentProtection);
      }

      return { success: true };
    } catch (error) {
      console.error('[Settings] Update failed:', error);
      return { success: false, error: String(error) };
    }
  });

  // --- Capture Research Handlers ---

  ipcMain.handle(IPC_CHANNELS.CAPTURE_GET_STATUS, async () => {
    return captureResearchService.getStatus(mainWindow);
  });

  ipcMain.handle(IPC_CHANNELS.CAPTURE_SET_PROTECTION, async (_event, enabled: boolean) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setContentProtection(enabled);
      const settings = await storageService.getSettings();
      settings.contentProtection = enabled;
      await storageService.saveSettings(settings);
      return { success: true };
    }
    return { success: false, error: 'Main window not available' };
  });

  // --- Live Screen Context & ADB Companion Handlers ---

  ipcMain.handle(IPC_CHANNELS.SCREEN_GET_CONTEXT, async () => {
    return screenContextService.getLatestEnvelope();
  });

  ipcMain.handle(IPC_CHANNELS.SCREEN_REFRESH_CONTEXT, async (_event, forceOcr = true) => {
    return screenContextService.captureAndExtract('manual_refresh', forceOcr);
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_GET_INFO, async () => {
    return mobileServer.getSessionInfo();
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_REVOKE_TOKENS, async () => {
    const revoked = mobileServer.revokeTokens();
    return { success: true, revoked };
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_ROTATE_PIN, async () => {
    const pairingPin = mobileServer.rotatePairingPin(true);
    return { success: true, pairingPin };
  });

  ipcMain.handle(IPC_CHANNELS.AUDIO_LOOPBACK_START, async (_event, deviceIndex?: number) => {
    return audioLoopbackService.start(deviceIndex);
  });

  ipcMain.handle(IPC_CHANNELS.AUDIO_LOOPBACK_STOP, async () => {
    return audioLoopbackService.stop();
  });

  ipcMain.handle(IPC_CHANNELS.AUDIO_LOOPBACK_STATUS, async () => {
    return {
      ...audioLoopbackService.getStatus(),
      echoMitigationMode: conversationTurnManager.speakerAttribution.getEchoMitigationMode(),
    };
  });

  ipcMain.handle(IPC_CHANNELS.TURN_GET_STATE, async () => {
    return conversationTurnManager.getSnapshot();
  });

  ipcMain.handle(IPC_CHANNELS.TURN_SET_PIN, async (_event, pinned: boolean) => {
    return conversationTurnManager.setPinned(pinned);
  });

  ipcMain.handle(IPC_CHANNELS.TURN_SET_MODE, async (_event, mode: InterviewMode) => {
    return conversationTurnManager.setInterviewMode(mode);
  });

  ipcMain.handle(IPC_CHANNELS.TURN_SET_LENGTH_MODE, async (_event, mode: AnswerLengthMode) => {
    return conversationTurnManager.setAnswerLengthMode(mode);
  });

  ipcMain.handle(IPC_CHANNELS.MEMORY_GET_SNAPSHOT, async () => {
    return conversationTurnManager.memory.getSnapshot();
  });

  ipcMain.handle(IPC_CHANNELS.QUALITY_GET_LATEST, async () => {
    return conversationTurnManager.getLatestQuality() || null;
  });

  ipcMain.handle(IPC_CHANNELS.CHAT_GET_HISTORY, async () => {
    return conversationTurnManager.getChatMessages();
  });

  ipcMain.handle(IPC_CHANNELS.CHAT_RESET, async () => {
    conversationTurnManager.reset();
    responseCache.clear();
    countedFinalizedCandTurnIds.clear();
    const snap = conversationTurnManager.getSnapshot();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('chat:reset');
    }
    mobileServer.broadcast({ type: 'chat_reset', payload: { sessionId: screenContextService.getSessionId() } });
    return snap;
  });

  ipcMain.handle(IPC_CHANNELS.TURN_PIVOT_ANSWER, async (_event, action: AnswerPivotAction) => {
    return handlePivotAnswer(action);
  });

  ipcMain.handle(IPC_CHANNELS.SESSION_GENERATE_SUMMARY, async () => {
    return handleGenerateSessionSummary();
  });

  ipcMain.handle(IPC_CHANNELS.ADB_OPEN_COMPANION, async (_event, customUrl?: string) => {
    const status = mobileServer.getStatus();
    const targetUrl = customUrl || `http://localhost:${status.port}/#/companion`;
    return adbBridgeService.openUrlOnDevices(targetUrl);
  });

  // --- Coding & Screen Analysis Handlers ---

  ipcMain.handle(
    IPC_CHANNELS.CODING_SOLVE_SCREEN,
    async (_event, language = 'python', customPrompt?: string) => {
      try {
        return await handleSolveScreen(language, customPrompt);
      } catch (error: any) {
        console.error('[CodingSolve] Failed:', error);
        mobileServer.broadcast({
          type: 'error',
          payload: { message: error.message || String(error) },
        });
        throw error;
      }
    }
  );

  // --- Mobile Companion Server Handlers ---

  ipcMain.handle(IPC_CHANNELS.MOBILE_GET_STATUS, async () => {
    return mobileServer.getStatus();
  });

  ipcMain.handle(IPC_CHANNELS.MOBILE_START_SERVER, async (_event, port = 3000) => {
    const settings = await storageService.getSettings();
    return mobileServer.start(port, Boolean(settings.lanModeEnabled));
  });

  // --- Session Handlers ---

  ipcMain.handle(IPC_CHANNELS.SESSIONS_LIST, async () => {
    return storageService.listSessions();
  });

  ipcMain.handle(IPC_CHANNELS.SESSIONS_SAVE, async (_event, session: Session) => {
    await storageService.saveSession(session);
    return { success: true };
  });

  ipcMain.handle(IPC_CHANNELS.SESSIONS_DELETE, async (_event, id: string) => {
    await storageService.deleteSession(id);
    return { success: true };
  });
}


// ============================================================
// Application Lifecycle
// ============================================================

app.whenReady().then(async () => {
  await storageService.initialize();

  const settings = await storageService.getSettings();
  ollamaService.configure(settings);
  groqService.configure(settings);
  codeSolverService.configure(settings);
  screenContextService.configure(settings);
  transcriptionService.configure(settings);
  knowledgeService.configure(settings);
  audioLoopbackService.configure(settings.pythonPath);
  conversationTurnManager.configure({
    adaptiveEndpointing: { enabled: true, ...(settings.endpointing || {}) },
    languageMode: settings.transcriptionLanguageMode || 'en',
  });

  audioLoopbackService.onLevel = (rms) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC_CHANNELS.AUDIO_LEVEL, rms);
    }
    mobileServer.broadcast({ type: 'audio_level', payload: rms });
  };
  audioLoopbackService.onVadState = (state, monoMs) => {
    conversationTurnManager.notifyChannelVad('interviewer_loopback', state, monoMs);
    mobileServer.broadcast({ type: 'vad_state', payload: { state } });
  };
  audioLoopbackService.onStatusChanged = (lbStatus) => {
    const withEchoMode = {
      ...lbStatus,
      echoMitigationMode: conversationTurnManager.speakerAttribution.getEchoMitigationMode(),
    };
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC_CHANNELS.AUDIO_LOOPBACK_STATUS, withEchoMode);
    }
    mobileServer.broadcast({
      type: 'session_info',
      payload: mobileServer.getSessionInfo(),
    });
  };
  audioLoopbackService.onSpeechSegment = (wavBuffer, meta) => {
    // Feed Channel A PCM waveform into echo reference ring immediately (before Whisper completes)
    conversationTurnManager.speakerAttribution.recordLoopbackPcmReference(
      wavBuffer,
      meta.monotonicStartMs,
      meta.monotonicEndMs
    );
    void handleAudioTranscribe(wavBuffer, 'interviewer_loopback', {
      seq: meta.segmentSeq,
      startMs: meta.capturedStartMs,
      endMs: meta.capturedEndMs,
      monoStartMs: meta.monotonicStartMs,
      monoEndMs: meta.monotonicEndMs,
      rmsPeak: meta.rmsPeak,
      deviceName: meta.deviceName,
      endReason: meta.endReason,
    }).catch((err) => {
      console.warn('[AudioLoopback] Transcription error:', sanitizeSecrets(err?.message || String(err)));
    });
  };

  conversationTurnManager.onStateChanged = (snap) => {
    const memTurns = snap.memory?.turns || [];
    for (const turn of memTurns) {
      if (
        turn.speaker === 'CANDIDATE' &&
        (turn.turn_status === 'finalized' || turn.turn_status === 'interrupted') &&
        !countedFinalizedCandTurnIds.has(turn.turn_id)
      ) {
        countedFinalizedCandTurnIds.add(turn.turn_id);
        telemetryService.recordTurnFinalized('candidate');
      }
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC_CHANNELS.TURN_STATE_UPDATE, snap);
    }
    mobileServer.broadcast({ type: 'turn_state_update', payload: snap });
  };

  conversationTurnManager.onTranscriptEvent = (ev) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('transcript:stateUpdate', ev);
    }
    mobileServer.broadcast({ type: 'transcript_state_update', payload: ev });
  };

  conversationTurnManager.onTriggerQuestion = (question, meta) => {
    telemetryService.recordTurnFinalized('question', meta.isBargeIn);
    void handleCoachQuestion(question, undefined, meta.chatHistory, {
      interviewMode: meta.interviewMode,
      answerLengthMode: meta.answerLengthMode,
      interruptionContext: meta.interruptionContext,
      memorySnapshot: meta.memorySnapshot,
      generationId: meta.generationId,
      isBargeIn: meta.isBargeIn,
      candidateSpokenContext: meta.candidateSpokenContext,
      source: meta.isBargeIn ? 'voice_bargein' : 'voice_interviewer',
      monoStartMs: meta.monoStartMs,
      monoEndMs: meta.monoEndMs,
    }).catch((err: any) => {
      const msg = sanitizeSecrets(err?.message || String(err));
      if (!/aborted/i.test(msg)) {
        console.warn('[TurnEngine] Auto-coach error:', msg);
      }
    });
  };

  // Synchronize session ID across ScreenContext & MobileServer
  mobileServer.setSessionId(screenContextService.getSessionId());

  // Push live screen updates to Mobile & Desktop whenever screen changes
  screenContextService.onContextUpdated = (envelope) => {
    conversationTurnManager.setScreenSequence(envelope.sequence_id);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC_CHANNELS.SCREEN_CONTEXT_UPDATED, envelope);
    }
    mobileServer.broadcast({
      type: 'screen_context_update',
      payload: envelope,
    });
  };

  // Setup Mobile Server Handlers
  mobileServer.getSettingsHandler = () => storageService.getSettings();
  mobileServer.saveSettingsHandler = async (newSettings) => {
    const current = await storageService.getSettings();
    const updated = { ...current, ...newSettings };
    await storageService.saveSettings(updated);
    ollamaService.configure(updated);
    groqService.configure(updated);
    codeSolverService.configure(updated);
    screenContextService.configure(updated);
    transcriptionService.configure(updated);
    knowledgeService.configure(updated);
    audioLoopbackService.configure(updated.pythonPath);
    conversationTurnManager.configure({
      adaptiveEndpointing: updated.endpointing,
      languageMode: updated.transcriptionLanguageMode || 'en',
    });
    return { success: true };
  };
  mobileServer.getProfileHandler = () => storageService.getProfile();
  mobileServer.saveProfileHandler = async (newProfile) => {
    await storageService.saveProfile(newProfile);
    await knowledgeService.syncProfile(newProfile);
    return { success: true };
  };
  mobileServer.listSessionsHandler = () => storageService.listSessions();
  mobileServer.saveSessionHandler = (s) => storageService.saveSession(s);
  mobileServer.deleteSessionHandler = (id) => storageService.deleteSession(id);
  mobileServer.checkHealthHandler = async () => {
    const { service } = await getActiveAIService();
    return service.healthCheck();
  };
  mobileServer.transcribeAudioChunkHandler = (buf, meta) =>
    handleAudioTranscribe(buf, 'microphone', meta);
  mobileServer.getCaptureStatusHandler = () => captureResearchService.getStatus(mainWindow);
  mobileServer.getScreenContextHandler = () => screenContextService.getLatestEnvelope();
  mobileServer.refreshScreenContextHandler = (forceOcr = true) =>
    screenContextService.captureAndExtract('manual_refresh', forceOcr);
  mobileServer.getScreenFrameHandler = (id) => screenContextService.getScreenshotBuffer(id);
  mobileServer.onEditorContextPush = (ctx) => screenContextService.receiveEditorContext(ctx);
  mobileServer.getAdbDevicesHandler = () => ({
    available: Boolean(adbBridgeService.getAdbPath()),
    adbPath: adbBridgeService.getAdbPath() || undefined,
    devices: adbBridgeService.getDevices(),
  });
  mobileServer.getAiMetaHandler = () => {
    const ragMeta = knowledgeService.getRetrievalMeta();
    return {
      provider: settings.aiProvider || 'ollama',
      model:
        settings.aiProvider === 'groq'
          ? groqService.getActiveModelName()
          : settings.modelName || 'llama3.2:3b',
      verifiedModels: groqService.getVerifiedModels(),
      asrMode: transcriptionService.getAsrMode(),
      ...ragMeta,
    };
  };
  mobileServer.getAudioLoopbackStatusHandler = () => ({
    ...audioLoopbackService.getStatus(),
    echoMitigationMode: conversationTurnManager.speakerAttribution.getEchoMitigationMode(),
  });
  mobileServer.startAudioLoopbackHandler = (deviceIndex?: number) =>
    audioLoopbackService.start(deviceIndex);
  mobileServer.stopAudioLoopbackHandler = () => audioLoopbackService.stop();
  mobileServer.getTurnStateHandler = () => conversationTurnManager.getSnapshot();
  mobileServer.setTurnPinHandler = (pinned: boolean) => conversationTurnManager.setPinned(pinned);
  mobileServer.setTurnModeHandler = (mode: InterviewMode) =>
    conversationTurnManager.setInterviewMode(mode);
  mobileServer.setTurnLengthModeHandler = (mode: AnswerLengthMode) =>
    conversationTurnManager.setAnswerLengthMode(mode);
  mobileServer.getMemorySnapshotHandler = () => conversationTurnManager.memory.getSnapshot();
  mobileServer.getLatestQualityHandler = () =>
    conversationTurnManager.getLatestQuality() || null;
  mobileServer.getMetricsHandler = () => telemetryService.getSnapshot();
  mobileServer.getChatHistoryHandler = () => conversationTurnManager.getChatMessages();
  mobileServer.resetChatHandler = () => {
    conversationTurnManager.reset();
    responseCache.clear();
    countedFinalizedCandTurnIds.clear();
    return conversationTurnManager.getSnapshot();
  };
  mobileServer.pivotAnswerHandler = (action: AnswerPivotAction) => handlePivotAnswer(action);
  mobileServer.generateSessionSummaryHandler = () => handleGenerateSessionSummary();
  mobileServer.syncGithubHandler = async (username: string) => {
    const profile = await storageService.getProfile();
    profile.githubUsername = username;
    await storageService.saveProfile(profile);
    return { success: true };
  };

  mobileServer.onSnapSolve = (language = 'python', customPrompt?: string) =>
    handleSolveScreen(language, customPrompt);

  mobileServer.onAskQuestion = (prompt, context, chatHistory, options) =>
    handleCoachQuestion(prompt, context, chatHistory, options);

  mobileServer.onStartAudio = (deviceId) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('remote:audio:start', deviceId);
    }
  };
  mobileServer.onStopAudio = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('remote:audio:stop');
    }
  };
  mobileServer.onToggleAudio = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('remote:audio:toggle');
    }
  };

  const mobilePort = settings.mobilePort || 3000;
  await mobileServer.start(mobilePort, Boolean(settings.lanModeEnabled));

  // Automatically initialize Channel A (Windows WASAPI playback loopback — non-fatal if unavailable, NEVER falls back to mic)
  void audioLoopbackService
    .start(settings.loopbackDeviceIndex ?? undefined)
    .then((lbStatus) => {
      if (lbStatus.active) {
        console.log(
          `[AudioLoopback] Auto-started Channel A (${lbStatus.backend}): ${lbStatus.deviceName}`
        );
      } else {
        console.warn(
          `[AudioLoopback] Channel A UNAVAILABLE (strict no-mic-fallback): ${lbStatus.lastError || 'No WASAPI loopback endpoint'}`
        );
      }
      mobileServer.broadcast({
        type: 'session_info',
        payload: mobileServer.getSessionInfo(),
      });
    })
    .catch((err) => {
      console.warn('[AudioLoopback] Auto-start warning:', err instanceof Error ? err.message : String(err));
    });

  // Start multi-device USB ADB reverse watchdog + live Screen Context monitor
  adbBridgeService.startWatchdog(mobilePort, 2000, () => {
    mobileServer.broadcast({
      type: 'session_info',
      payload: mobileServer.getSessionInfo(),
    });
  });
  screenContextService.startMonitoring(2000);

  // Warm Groq verified model list on startup if configured
  if (settings.aiProvider === 'groq') {
    groqService.healthCheck().catch(() => {});
  }

  // Sync knowledge base on startup with candidate profile and my_data folder
  const profile = await storageService.getProfile();
  const myDataPath = path.join(process.cwd(), 'my_data');
  knowledgeService
    .syncProfile(profile, myDataPath)
    .then(() => {
      mobileServer.broadcast({
        type: 'session_info',
        payload: mobileServer.getSessionInfo(),
      });
    })
    .catch((e) => {
      console.error('[Knowledge Base] Startup sync failed:', e);
    });

  registerIpcHandlers();

  const isHeadless = process.argv.includes('--headless') || process.argv.includes('--stealth');
  mainWindow = createMainWindow(isHeadless);

  if (isHeadless) {
    mainWindow.hide();
    mainWindow.setSkipTaskbar(true);
    console.log(`\n======================================================`);
    console.log(`[InterviewPilot] HEADLESS ENGINE ACTIVE on :${mobilePort}`);
    console.log(`Zero visible UI on laptop. Open http://localhost:${mobilePort}/#/companion on USB Android!`);
    console.log(`======================================================\n`);
  } else if (settings.contentProtection) {
    mainWindow.setContentProtection(true);
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && !isHeadless) {
      mainWindow = createMainWindow();
    }
  });

  // Keep headless/background Companion Engine alive on :3000 even if laptop window is closed
  app.on('window-all-closed', () => {
    console.log(
      `[InterviewPilot] Desktop window closed — Companion Engine stays active on :${mobilePort} (Ctrl+C to exit).`
    );
  });

  app.on('before-quit', () => {
    screenContextService.stopMonitoring();
    adbBridgeService.stopWatchdog();
    knowledgeService.dispose();
    transcriptionService.dispose();
    loopbackAsrCoordinator.dispose();
    micAsrCoordinator.dispose();
    conversationTurnManager.dispose();
    void audioLoopbackService.stop();
    void mobileServer.stop();
  });

  console.log('[InterviewPilot] Application ready');
});

// ============================================================
// Knowledge Base Helper Functions
// ============================================================

async function parseGitHubRepo(
  repoName: string,
  desc: string,
  lang: string,
  topics: string[],
  readme: string,
  settings: Settings
): Promise<Partial<ProjectEntry>> {
  if (!readme && !desc) {
    return { name: repoName, description: '', technologies: [lang, ...topics].filter(Boolean) };
  }

  const prompt = `Convert the following GitHub repository into a structured project details JSON.
Repository: ${repoName}
Description: ${desc}
Language: ${lang}
Topics: ${topics.join(', ')}
README Content Snippet:
${readme.slice(0, 1000)}

Return ONLY a valid JSON object matching this schema. Do not output markdown code blocks backticks, explanations, or extra tags.

JSON Schema:
{
  "name": "string",
  "description": "string (brief summary)",
  "problemSolved": "string (what problem this project solves)",
  "architecture": "string (brief description of tech stack & layout)",
  "technologies": ["string"],
  "challenges": "string (one major challenge in development)",
  "solutions": "string (how that challenge was solved)",
  "lessonsLearned": "string (what was learned)",
  "futureImprovements": "string (what to add or improve today)"
}`;

  try {
    const response = await fetch(`${settings.ollamaUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: settings.modelName,
        prompt: prompt,
        system: "You are a JSON parser. Output only valid JSON. Do not include markdown code block backticks.",
        format: "json",
        stream: false
      })
    });
    if (response.ok) {
      const data = await response.json() as any;
      return JSON.parse(data.response);
    }
  } catch (e) {
    console.error(`[GitHub Sync] AI parse failed for repo ${repoName}:`, e);
  }
  return {
    name: repoName,
    description: desc || `GitHub Repository ${repoName}`,
    technologies: [lang, ...topics].filter(Boolean),
    problemSolved: desc || '',
  };
}

async function parseResumeOrLinkedInText(
  rawText: string,
  isLinkedIn: boolean,
  settings: Settings
): Promise<Partial<Profile>> {
  const sourceName = isLinkedIn ? 'LinkedIn Profile' : 'Resume';
  const prompt = `You are an expert resume parser. Extract structured profile data from the raw text of this ${sourceName}.
Raw Text:
${rawText}

Return ONLY a valid JSON object matching this schema. Do not output markdown, explanations, or extra tags.

JSON Schema:
{
  "name": "string (candidate name, leave blank if not found)",
  "headline": "string (professional headline, leave blank if not found)",
  "about": "string (summary, leave blank if not found)",
  "education": "string (education summary, e.g. BS in Electrical Engineering, UET Lahore)",
  "skills": ["string (skill names, e.g. Python, FastAPI)"],
  "experience": [
    {
      "title": "string",
      "company": "string",
      "duration": "string (e.g. 2025 - Present)",
      "description": "string",
      "highlights": ["string (bullet points)"]
    }
  ],
  "projects": [
    {
      "name": "string",
      "description": "string",
      "technologies": ["string"]
    }
  ],
  "certifications": [
    {
      "name": "string",
      "issuer": "string",
      "date": "string"
    }
  ],
  "achievements": ["string"]
}`;

  try {
    const response = await fetch(`${settings.ollamaUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: settings.modelName,
        prompt: prompt,
        system: "You are a JSON parser. Output only valid JSON. Do not include markdown code block backticks.",
        format: "json",
        stream: false
      })
    });
    if (response.ok) {
      const data = await response.json() as any;
      return JSON.parse(data.response);
    }
  } catch (e) {
    console.error(`[AI Parser] Structuring failed for ${sourceName}:`, e);
  }
  return {};
}

function mergeProfileData(current: Profile, parsed: Partial<Profile>): Profile {
  const merged = { ...current };

  if (parsed.name && !merged.name) merged.name = parsed.name;
  if (parsed.headline && !merged.headline) merged.headline = parsed.headline;
  if (parsed.about && !merged.about) merged.about = parsed.about;
  if (parsed.education && !merged.education) merged.education = parsed.education;

  if (parsed.skills) {
    const cleanSkills = parsed.skills.filter(Boolean);
    merged.skills = Array.from(new Set([...merged.skills, ...cleanSkills]));
    if (!merged.skillsMatrix) merged.skillsMatrix = [];
    cleanSkills.forEach((s) => {
      if (s && !merged.skillsMatrix!.some((sm) => sm.skillName && sm.skillName.toLowerCase() === s.toLowerCase())) {
        merged.skillsMatrix!.push({ skillName: s, confidence: 5 });
      }
    });
  }

  if (parsed.projects) {
    parsed.projects.forEach((p) => {
      if (!p || !p.name) return;
      const idx = merged.projects.findIndex((ep) => ep.name && ep.name.toLowerCase() === p.name.toLowerCase());
      if (idx === -1) {
        merged.projects.push({
          name: p.name,
          description: p.description || '',
          technologies: p.technologies || [],
          highlights: []
        });
      } else {
        merged.projects[idx] = {
          ...merged.projects[idx],
          ...p,
          technologies: Array.from(new Set([...(merged.projects[idx].technologies || []), ...(p.technologies || [])])),
        };
      }
    });
  }

  if (parsed.experience) {
    parsed.experience.forEach((e) => {
      if (!e) return;
      const idx = merged.experience.findIndex(
        (ee) =>
          ee &&
          (ee.company || '').toLowerCase() === (e.company || '').toLowerCase() &&
          (ee.title || '').toLowerCase() === (e.title || '').toLowerCase()
      );
      if (idx === -1) {
        merged.experience.push({
          title: e.title || '',
          company: e.company || '',
          duration: e.duration || '',
          description: e.description || '',
          highlights: e.highlights || []
        });
      }
    });
  }

  if (parsed.certifications) {
    if (!merged.certifications) merged.certifications = [];
    parsed.certifications.forEach((c) => {
      if (!c || !c.name) return;
      if (!merged.certifications!.some((ec) => ec.name && ec.name.toLowerCase() === c.name.toLowerCase())) {
        merged.certifications!.push({
          name: c.name,
          issuer: c.issuer || '',
          date: c.date || ''
        });
      }
    });
  }

  if (parsed.achievements) {
    const cleanAchievements = parsed.achievements.filter(Boolean);
    merged.achievements = Array.from(new Set([...merged.achievements, ...cleanAchievements]));
  }

  return merged;
}

// Quit when all windows are closed (except macOS)
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// ============================================================
// Global Error Handling
// ============================================================

process.on('uncaughtException', (error) => {
  console.error('[Fatal] Uncaught exception:', error);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Fatal] Unhandled promise rejection:', reason);
});
