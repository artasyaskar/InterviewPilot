/**
 * InterviewPilot — Futuristic ChatGPT-Style Mobile Companion HUD (`/#/companion`)
 *
 * Designed for USB `adb reverse` (`http://localhost:3000/#/companion`) or authenticated LAN HTTPS:
 * - Sub-second self-healing WebSocket link (tappable status badge + heartbeat watchdog)
 * - Scrolling ChatGPT-style conversation thread with unified server-side multi-turn memory
 * - Automatic bubble capture for BOTH typed prompts AND live interviewer voice / barge-ins
 * - Live streaming assistant bubble with 3-Second Glance Anchors auto-checkoff,
 *   collapsible Deep Technical Details, tappable cleaned Follow-Up chips, Claim-Check badge,
 *   & categorized Evidence Provenance drawer
 * - Compact Live Screen Context strip (thumbnail + tap-to-zoom + OCR drawer)
 * - Zero-friction ChatGPT-style composer (clears instantly on send, never hijacked by VAD)
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type {
  AnswerLengthMode,
  AnswerPivotAction,
  ClaimVerificationResult,
  CodingSolution,
  CompanionChatMessage,
  CompanionSessionInfo,
  IncrementalTranscriptEvent,
  InterviewMode,
  LiveQualityEvaluation,
  OllamaResponse,
  ScreenContextEnvelope,
  SessionDebrief,
  TurnStateSnapshot,
} from '../../shared/types';
import { useAudio } from '../hooks/useAudio';
import { useTranscription } from '../hooks/useTranscription';
import { classifyUtterance } from '../../shared/speechClassifier';
import {
  computeElementOffsetTopWithin,
  computeResponseAnchorScrollTop,
  isViewportNearLatestAnswer,
  resolveScrollAnchorKey,
} from '../../shared/scrollMath';
import { FlippedVirtualKeyboard } from '../components/FlippedVirtualKeyboard';

function upsertChatMessages(
  prev: CompanionChatMessage[],
  incoming: CompanionChatMessage
): CompanionChatMessage[] {
  const idx = prev.findIndex(
    (m) =>
      m.id === incoming.id ||
      Boolean(
        incoming.generationId &&
          m.role === incoming.role &&
          m.generationId === incoming.generationId
      ) ||
      Boolean(
        incoming.role === 'user' &&
          incoming.generationId &&
          m.role === 'user' &&
          !m.generationId &&
          m.text.trim().toLowerCase() === incoming.text.trim().toLowerCase()
      )
  );
  if (idx >= 0) {
    const next = [...prev];
    next[idx] = { ...next[idx], ...incoming };
    return next;
  }
  return [...prev.slice(-59), incoming];
}

function cleanFollowUpPrompt(raw: string): string {
  const cleaned = raw
    .replace(/^[-*•\d.)\s]+/, '')
    .replace(/^follow[- ]?up\s*:\s*/i, '')
    .trim();
  const quoted = cleaned.match(/^["'“]([^"'”]+)["'”]/);
  if (quoted && quoted[1].trim().length > 4) {
    return quoted[1].trim();
  }
  return cleaned.split(/\s+[–—-]\s+(?:be ready|explain|highlight|prepare)/i)[0].trim();
}

export default function MobileCompanionPage() {
  const navigate = useNavigate();
  const transcription = useTranscription();

  // Connection & Session State
  const [wsConnected, setWsConnected] = useState(true);
  const [isManualReconnecting, setIsManualReconnecting] = useState(false);
  const [sessionInfo, setSessionInfo] = useState<CompanionSessionInfo | null>(null);
  const [wakeLockStatus, setWakeLockStatus] = useState<'active' | 'unsupported' | 'denied'>('unsupported');
  const [pinRequired, setPinRequired] = useState(false);
  const [pinInput, setPinInput] = useState('');
  const [pinError, setPinError] = useState('');

  // Live Laptop Screen Context State
  const [screenCtx, setScreenCtx] = useState<ScreenContextEnvelope | null>(null);
  const [freshnessSec, setFreshnessSec] = useState<number>(0);
  const [isRefreshingScreen, setIsRefreshingScreen] = useState(false);
  const [showZoomModal, setShowZoomModal] = useState(false);
  const [showExtractedDrawer, setShowExtractedDrawer] = useState(false);

  // Conversation Thread & Composer State
  const [messages, setMessages] = useState<CompanionChatMessage[]>([]);
  const [questionInput, setQuestionInput] = useState('');
  const [screenMode, setScreenMode] = useState<'auto' | 'force'>('auto');
  const [selectedLang, setSelectedLang] = useState('python');
  const [isGenerating, setIsGenerating] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [streamingScreenSeq, setStreamingScreenSeq] = useState<number | undefined>(undefined);
  const [lastAnswer, setLastAnswer] = useState<OllamaResponse | null>(null);
  const [isSolvingCode, setIsSolvingCode] = useState(false);
  const [streamingCode, setStreamingCode] = useState('');
  const [loopbackActive, setLoopbackActive] = useState(false);

  // Per-Message UI Toggles
  const [expandedDeepIds, setExpandedDeepIds] = useState<Record<string, boolean>>({});
  const [expandedEvidenceIds, setExpandedEvidenceIds] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [showControlsDrawer, setShowControlsDrawer] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [flip180, setFlip180] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('ip_hud_flip_180') === '1';
    } catch {
      return false;
    }
  });
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [showVirtualKeyboard, setShowVirtualKeyboard] = useState<boolean>(false);

  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  const toggleFlip180 = useCallback(() => {
    setFlip180((prev) => {
      const next = !prev;
      if (!next) setShowVirtualKeyboard(false);
      try {
        window.localStorage.setItem('ip_hud_flip_180', next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  const toggleFullscreen = useCallback(async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen?.();
      } else {
        await document.exitFullscreen?.();
      }
    } catch {
      // ignore if fullscreen denied on mobile browser
    }
  }, []);

  // Turn Engine, Incremental Captions, Coach Quality & Debrief
  const [turnState, setTurnState] = useState<TurnStateSnapshot | null>(null);
  const [transcriptEvent, setTranscriptEvent] = useState<IncrementalTranscriptEvent | null>(null);
  const [liveQuality, setLiveQuality] = useState<LiveQualityEvaluation | null>(null);
  const [speakElapsedSec, setSpeakElapsedSec] = useState(0);
  const [hapticsEnabled, setHapticsEnabled] = useState(true);
  const [debriefModal, setDebriefModal] = useState<SessionDebrief | null>(null);
  const [isLoadingDebrief, setIsLoadingDebrief] = useState(false);
  const [asrMode, setAsrMode] = useState<'hybrid_free' | 'local_whisper' | 'groq_cloud'>('hybrid_free');

  // Refs & State for Generation Fencing, Voice Stitching & Smart Transform-Invariant Auto-Scroll
  const activeGenerationIdRef = useRef<string | null>(null);
  const [activeGenerationId, setActiveGenerationId] = useState<string | null>(null);
  const setCurrentGenerationId = useCallback((id: string | null) => {
    activeGenerationIdRef.current = id;
    setActiveGenerationId(id);
  }, []);
  const stitchTimerRef = useRef<NodeJS.Timeout | null>(null);
  const stitchBufferRef = useRef<string>('');
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const latestResponseTopRef = useRef<HTMLDivElement | null>(null);
  const lastAnchoredResponseKeyRef = useRef<string | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef<boolean>(true);
  const wasConnectedRef = useRef<boolean>(true);

  const scrollToResponseStart = useCallback((smooth = true) => {
    const container = scrollContainerRef.current;
    const topEl = latestResponseTopRef.current;
    if (container && topEl) {
      const offsetTop = computeElementOffsetTopWithin(topEl, container);
      if (offsetTop !== null) {
        const targetTop = computeResponseAnchorScrollTop(
          offsetTop,
          container.scrollHeight,
          container.clientHeight,
          8
        );
        container.scrollTo({ top: targetTop, behavior: smooth ? 'smooth' : 'auto' });
        isNearBottomRef.current = true;
        setShowScrollBottom(false);
        return;
      }
    }
    if (container) {
      const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
      container.scrollTo({ top: maxTop, behavior: smooth ? 'smooth' : 'auto' });
    }
    isNearBottomRef.current = true;
    setShowScrollBottom(false);
  }, []);

  const scrollToBottom = useCallback((smooth = true) => {
    const container = scrollContainerRef.current;
    if (container) {
      const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
      container.scrollTo({ top: maxTop, behavior: smooth ? 'smooth' : 'auto' });
    }
    isNearBottomRef.current = true;
    setShowScrollBottom(false);
  }, []);

  const handleFeedScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const latestAnswerOffsetTop = computeElementOffsetTopWithin(latestResponseTopRef.current, el);
    const near = isViewportNearLatestAnswer({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      latestAnswerOffsetTop,
      tolerance: 120,
    });
    isNearBottomRef.current = near;
    setShowScrollBottom(!near);
  }, []);

  const latestAssistantMsg = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'assistant' && !messages[i].codingSolution) {
        return messages[i];
      }
    }
    return null;
  }, [messages]);
  const latestAssistantId = latestAssistantMsg?.id || null;

  // Teleprompter Auto-Scroll: anchor viewport ONCE per generationId cleanly to the TOP of the new answer
  // (works identically in 0 deg and 180 deg rotated DOM and handles rapid consecutive barge-in generations)
  useEffect(() => {
    const genAnchorKey = resolveScrollAnchorKey({
      isGenerating,
      isSolvingCode,
      activeGenerationId,
      latestAssistantGenerationId: latestAssistantMsg?.generationId,
      latestAssistantId,
    });
    if (!genAnchorKey || genAnchorKey === lastAnchoredResponseKeyRef.current) {
      return;
    }
    lastAnchoredResponseKeyRef.current = genAnchorKey;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        scrollToResponseStart(true);
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [
    isGenerating,
    isSolvingCode,
    activeGenerationId,
    latestAssistantId,
    latestAssistantMsg?.generationId,
    scrollToResponseStart,
  ]);

  const flipScrollReadyRef = useRef<boolean>(false);
  flipScrollReadyRef.current = Boolean(latestAssistantId || isGenerating || isSolvingCode);

  // Re-anchor cleanly whenever the user toggles 180-degree HUD flip so latest response stays framed
  useEffect(() => {
    if (!flipScrollReadyRef.current) return;
    const raf = requestAnimationFrame(() => {
      scrollToResponseStart(false);
    });
    return () => cancelAnimationFrame(raf);
  }, [flip180, scrollToResponseStart]);

  // Request Screen WakeLock on mount so phone stays awake during interview
  useEffect(() => {
    let wakeLock: any = null;
    const acquireWakeLock = async () => {
      try {
        const nav = navigator as any;
        if (nav.wakeLock && typeof nav.wakeLock.request === 'function') {
          wakeLock = await nav.wakeLock.request('screen');
          setWakeLockStatus('active');
        } else {
          setWakeLockStatus('unsupported');
        }
      } catch {
        setWakeLockStatus('denied');
      }
    };
    void acquireWakeLock();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void acquireWakeLock();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      try {
        wakeLock?.release?.();
      } catch {
        // ignore
      }
    };
  }, []);

  // Load initial session + screen context + server-persisted chat thread
  const loadInitialState = useCallback(async () => {
    try {
      const [sess, ctx, lb, ts, ql, history, savedSettings] = await Promise.all([
        window.electronAPI.getSessionInfo?.(),
        window.electronAPI.getScreenContext?.(),
        window.electronAPI.getAudioLoopbackStatus?.(),
        window.electronAPI.getTurnState?.(),
        window.electronAPI.getLatestQuality?.(),
        window.electronAPI.getChatHistory?.(),
        window.electronAPI.getSettings?.(),
      ]);
      if (savedSettings?.asrMode) {
        setAsrMode(savedSettings.asrMode);
      }
      if (sess && (sess as any).error) {
        setPinRequired(true);
        return;
      }
      if (sess) setSessionInfo(sess);
      if (ctx) setScreenCtx(ctx);
      if (lb) setLoopbackActive(Boolean(lb.active));
      if (ts && !('error' in ts)) {
        setTurnState(ts);
        if (ts.currentGenerationId) setCurrentGenerationId(ts.currentGenerationId);
      }
      if (ql && !('error' in ql)) setLiveQuality(ql);
      if (Array.isArray(history) && history.length > 0) {
        setMessages((prev) => {
          let merged = [...prev];
          for (const m of history) {
            merged = upsertChatMessages(merged, m);
          }
          return merged;
        });
      }
      setPinRequired(false);
    } catch {
      // ignore if offline
    }
  }, [setCurrentGenerationId]);

  useEffect(() => {
    void loadInitialState();

    const bridge = (window as any).__ipBridge;
    const unsubWs = bridge?.onWsState?.((connected: boolean) => {
      setWsConnected(connected);
      if (connected) {
        setIsManualReconnecting(false);
        if (!wasConnectedRef.current) {
          void loadInitialState();
        }
      }
      wasConnectedRef.current = connected;
    });
    const unsubSess = bridge?.onSessionInfo?.((info: CompanionSessionInfo) => {
      setSessionInfo(info);
      if (info.audioLoopback) {
        setLoopbackActive(Boolean(info.audioLoopback.active));
      }
    });

    const unsubScreen = window.electronAPI.onScreenContextUpdate?.((env: ScreenContextEnvelope) => {
      setScreenCtx(env);
    });

    const unsubChatSync = window.electronAPI.onChatHistorySync?.((history: CompanionChatMessage[]) => {
      if (!Array.isArray(history)) return;
      setMessages((prev) => {
        if (history.length === 0) return prev;
        let merged = [...prev];
        for (const m of history) {
          merged = upsertChatMessages(merged, m);
        }
        return merged;
      });
    });

    const unsubChatReset = window.electronAPI.onChatReset?.(() => {
      setMessages([]);
      setLastAnswer(null);
      setStreamingText('');
      setStreamingCode('');
      setIsGenerating(false);
      setIsSolvingCode(false);
      lastAnchoredResponseKeyRef.current = null;
      setCurrentGenerationId(null);
    });

    const unsubStart = window.electronAPI.onOllamaStart?.((startPayload: any) => {
      const genId: string | undefined = startPayload?.generationId;
      if (genId) {
        setCurrentGenerationId(genId);
      }
      setIsGenerating(true);
      setStreamingText('');
      setStreamingScreenSeq(startPayload?.screenSeqUsed);

      if (startPayload?.prompt && startPayload?.source !== 'pivot') {
        const promptText = String(startPayload.prompt).trim();
        if (promptText) {
          setMessages((prev) =>
            upsertChatMessages(prev, {
              id: genId ? `u_${genId}` : `u_${Date.now()}`,
              role: 'user',
              text: promptText,
              timestamp: new Date().toISOString(),
              source: startPayload?.source || 'typed',
              generationId: genId,
            })
          );
        }
      }
    });

    const unsubStream = bridge?.onCoachStreamWithMeta
      ? bridge.onCoachStreamWithMeta((pkt: { chunk: string; generationId?: string }) => {
          if (
            pkt.generationId &&
            activeGenerationIdRef.current &&
            pkt.generationId !== activeGenerationIdRef.current
          ) {
            return;
          }
          if (pkt.generationId && !activeGenerationIdRef.current) {
            setCurrentGenerationId(pkt.generationId);
          }
          setIsGenerating(true);
          setStreamingText((prev) => prev + pkt.chunk);
        })
      : window.electronAPI.onOllamaStream((chunk: string) => {
          setIsGenerating(true);
          setStreamingText((prev) => prev + chunk);
        });

    const unsubDone = window.electronAPI.onOllamaDone?.((payload: any) => {
      if (
        payload &&
        typeof payload === 'object' &&
        payload.generationId &&
        activeGenerationIdRef.current &&
        payload.generationId !== activeGenerationIdRef.current
      ) {
        return;
      }
      setIsGenerating(false);
      setStreamingText('');
      if (payload && typeof payload === 'object') {
        const resp = payload as OllamaResponse;
        if (resp.generationId) setCurrentGenerationId(resp.generationId);
        setLastAnswer(resp);
        setMessages((prev) =>
          upsertChatMessages(prev, {
            id: resp.generationId ? `a_${resp.generationId}` : `a_${Date.now()}`,
            role: 'assistant',
            text: resp.response || '',
            timestamp: resp.created_at || new Date().toISOString(),
            generationId: resp.generationId,
            glanceAnchors: resp.glanceAnchors,
            deepDetails: resp.deepDetails,
            likelyFollowUps: resp.likelyFollowUps,
            targetLength: resp.answerLengthUsed,
            screenSeqUsed: resp.screenSeqUsed,
            screenWindowTitle: resp.screenWindowTitle,
            evidenceSources: resp.evidenceSources,
          })
        );
      } else if (typeof payload === 'string' && payload.trim()) {
        const resp: OllamaResponse = { model: 'groq', response: payload, done: true };
        setLastAnswer(resp);
        setMessages((prev) =>
          upsertChatMessages(prev, {
            id: `a_${Date.now()}`,
            role: 'assistant',
            text: payload,
            timestamp: new Date().toISOString(),
          })
        );
      }
    });

    const unsubClaim = window.electronAPI.onClaimCheckResult?.((res: ClaimVerificationResult) => {
      if (res.generationId) {
        setMessages((prev) =>
          prev.map((m) =>
            m.role === 'assistant' && m.generationId === res.generationId
              ? { ...m, claimCheck: res }
              : m
          )
        );
      } else {
        setMessages((prev) => {
          for (let i = prev.length - 1; i >= 0; i--) {
            if (prev[i].role === 'assistant' && !prev[i].codingSolution) {
              const next = [...prev];
              next[i] = { ...next[i], claimCheck: res };
              return next;
            }
          }
          return prev;
        });
      }
      if (hapticsEnabled && res.overallStatus === 'UNSUPPORTED') {
        try {
          navigator.vibrate?.([45, 30, 45]);
        } catch {
          // ignore
        }
      }
    });

    const unsubTurn = window.electronAPI.onTurnStateUpdate?.((snap: TurnStateSnapshot) => {
      if (snap.currentGenerationId) {
        setCurrentGenerationId(snap.currentGenerationId);
      }
      // Deliberately NEVER overwrite questionInput here so typing stays uninterrupted
      setTurnState(snap);
      if (hapticsEnabled && snap.phase === 'BARGE_IN_DETECTED') {
        try {
          navigator.vibrate?.([45, 30, 45]);
        } catch {
          // ignore
        }
      }
    });

    const unsubTranscriptState = window.electronAPI.onTranscriptStateUpdate?.(
      (ev: IncrementalTranscriptEvent) => {
        setTranscriptEvent(ev);
      }
    );
    const unsubQuality = window.electronAPI.onQualityCoachUpdate?.(
      (q: LiveQualityEvaluation) => {
        setLiveQuality(q);
      }
    );
    const unsubCodeStream = window.electronAPI.onCodingStream((chunk: string) => {
      setIsSolvingCode(true);
      setStreamingCode((prev) => prev + chunk);
    });
    const unsubCodeDone = window.electronAPI.onCodingResponse((sol: CodingSolution) => {
      setIsSolvingCode(false);
      setStreamingCode('');
      setMessages((prev) =>
        upsertChatMessages(prev, {
          id: `code_ws_${sol.screenshotId || sol.screenSeqUsed || sol.problemTitle || 'latest'}`,
          role: 'assistant',
          text:
            sol.spokenPitch ||
            `Solved ${sol.problemTitle || 'screen problem'} (${sol.timeComplexity}, ${sol.spaceComplexity}).`,
          timestamp: new Date().toISOString(),
          source: 'coding',
          screenSeqUsed: sol.screenSeqUsed,
          codingSolution: sol,
        })
      );
    });

    return () => {
      unsubWs?.();
      unsubSess?.();
      unsubScreen?.();
      unsubChatSync?.();
      unsubChatReset?.();
      unsubStart?.();
      unsubStream();
      unsubDone?.();
      unsubClaim?.();
      unsubTurn?.();
      unsubTranscriptState?.();
      unsubQuality?.();
      unsubCodeStream();
      unsubCodeDone();
    };
  }, [hapticsEnabled, loadInitialState, setCurrentGenerationId]);

  // Pace timer while Candidate is speaking aloud
  useEffect(() => {
    if (turnState?.phase !== 'CANDIDATE_ANSWERING') {
      setSpeakElapsedSec(0);
      return;
    }
    const timer = setInterval(() => {
      setSpeakElapsedSec((s) => s + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [turnState?.phase, lastAnswer?.created_at]);

  // Freshness ticker every 1s
  useEffect(() => {
    const timer = setInterval(() => {
      if (!screenCtx?.captured_at) return;
      const ageMs = Date.now() - Date.parse(screenCtx.captured_at);
      setFreshnessSec(Math.max(0, Math.round(ageMs / 1000)));
    }, 1000);
    return () => clearInterval(timer);
  }, [screenCtx?.captured_at]);

  const askQuestion = useCallback(
    async (qText: string, forceScreen = false) => {
      const clean = qText.trim();
      if (!clean) return;

      // Clear composer IMMEDIATELY so user can start typing next prompt effortlessly
      setQuestionInput('');
      isNearBottomRef.current = true;

      const localUserId = `u_local_${Date.now()}`;
      const historyPayload = messages
        .filter((m) => m.text.trim().length > 0)
        .slice(-12)
        .map((m) => ({
          role: m.role,
          content: m.codingSolution
            ? `${m.text}\n[Code in ${m.codingSolution.language}]:\n${m.codingSolution.code.slice(0, 600)}`
            : m.text,
        }));

      setMessages((prev) =>
        upsertChatMessages(prev, {
          id: localUserId,
          role: 'user',
          text: clean,
          timestamp: new Date().toISOString(),
          source: 'typed',
        })
      );
      setIsGenerating(true);
      setStreamingText('');

      try {
        const resp = await window.electronAPI.generateResponse(clean, undefined, historyPayload, {
          includeScreen: forceScreen || screenMode === 'force',
          forceFreshScreen: forceScreen || screenMode === 'force',
        });
        setLastAnswer(resp);
        setStreamingText('');
        if (resp?.generationId) setCurrentGenerationId(resp.generationId);
        setMessages((prev) => {
          const stampedUser = prev.map((m) =>
            m.id === localUserId && resp?.generationId ? { ...m, generationId: resp.generationId } : m
          );
          return upsertChatMessages(stampedUser, {
            id: resp?.generationId ? `a_${resp.generationId}` : `a_${Date.now()}`,
            role: 'assistant',
            text: resp?.response || '',
            timestamp: resp?.created_at || new Date().toISOString(),
            generationId: resp?.generationId,
            glanceAnchors: resp?.glanceAnchors,
            deepDetails: resp?.deepDetails,
            likelyFollowUps: resp?.likelyFollowUps,
            targetLength: resp?.answerLengthUsed,
            screenSeqUsed: resp?.screenSeqUsed,
            screenWindowTitle: resp?.screenWindowTitle,
            evidenceSources: resp?.evidenceSources,
          });
        });
      } catch (err: any) {
        setStreamingText('');
        const errMsg = err?.message || String(err);
        const friendlyText = /failed to fetch|networkerror/i.test(errMsg)
          ? 'Laptop engine is offline or unreachable. Start InterviewPilot on your laptop (.\\scripts\\start-companion.ps1), then tap Reconnect ↻.'
          : `Connection / Generation Error: ${errMsg}`;
        setMessages((prev) =>
          upsertChatMessages(prev, {
            id: `a_err_${Date.now()}`,
            role: 'assistant',
            text: friendlyText,
            timestamp: new Date().toISOString(),
          })
        );
      } finally {
        setIsGenerating(false);
      }
    },
    [messages, screenMode, setCurrentGenerationId]
  );

  // Voice VAD segment handler (prefers server ConversationTurnManager; never hijacks composer input)
  const handleVoiceSegment = useCallback(
    (transcribedText: string, meta?: any) => {
      const clean = transcribedText.trim();
      if (!clean) return;
      if (meta?.handledByServer) return;

      const classification = classifyUtterance(clean, {
        activeSuggestion: lastAnswer?.response || '',
        hasActiveSuggestion: Boolean(lastAnswer?.response && lastAnswer.response.length > 15),
        phase: turnState?.phase,
      });

      if (classification.role === 'filler') return;
      if (classification.role === 'answer') {
        transcription.addVoiceAnswer(clean);
        return;
      }

      const qText = classification.extractedQuestion || clean;
      transcription.addVoiceQuestion(qText);

      if (classification.isBargeIn) {
        stitchBufferRef.current = '';
        void askQuestion(qText);
        return;
      }

      stitchBufferRef.current = stitchBufferRef.current
        ? `${stitchBufferRef.current} ${qText}`
        : qText;

      if (stitchTimerRef.current) clearTimeout(stitchTimerRef.current);
      const merged = stitchBufferRef.current;

      void askQuestion(merged);
      stitchTimerRef.current = setTimeout(() => {
        stitchBufferRef.current = '';
      }, 2600);
    },
    [askQuestion, lastAnswer?.response, transcription, turnState?.phase]
  );

  const audio = useAudio(handleVoiceSegment);

  const handleManualReconnect = async () => {
    const bridge = (window as any).__ipBridge;
    setIsManualReconnecting(true);
    try {
      await bridge?.reconnectNow?.();
      await loadInitialState();
    } finally {
      setIsManualReconnecting(false);
    }
  };

  const handleNewChat = async () => {
    try {
      const snap = await window.electronAPI.resetChat?.();
      if (snap) setTurnState(snap);
    } catch {
      // ignore offline
    }
    setMessages([]);
    setLastAnswer(null);
    setStreamingText('');
    setStreamingCode('');
    setQuestionInput('');
    lastAnchoredResponseKeyRef.current = null;
    setCurrentGenerationId(null);
  };

  const handleSetMode = async (mode: InterviewMode) => {
    const snap = await window.electronAPI.setInterviewMode?.(mode);
    if (snap) setTurnState(snap);
  };

  const handleSetLengthMode = async (mode: AnswerLengthMode) => {
    const snap = await window.electronAPI.setAnswerLengthMode?.(mode);
    if (snap) setTurnState(snap);
  };

  const handleSetAsrMode = async (nextAsrMode: 'hybrid_free' | 'local_whisper' | 'groq_cloud') => {
    setAsrMode(nextAsrMode);
    try {
      await window.electronAPI.updateSettings?.({ asrMode: nextAsrMode });
    } catch {
      // ignore if offline
    }
  };

  const handleTogglePin = async () => {
    const next = !turnState?.isPinned;
    const snap = await window.electronAPI.setTurnPin?.(next);
    if (snap) setTurnState(snap);
  };

  const handlePivot = async (action: AnswerPivotAction) => {
    setIsGenerating(true);
    setStreamingText('');
    isNearBottomRef.current = true;
    try {
      const resp = await window.electronAPI.pivotLastAnswer?.(action);
      if (resp) {
        setLastAnswer(resp);
        setStreamingText('');
        if (resp.generationId) setCurrentGenerationId(resp.generationId);
        setMessages((prev) =>
          upsertChatMessages(prev, {
            id: resp.generationId ? `a_${resp.generationId}` : `a_pivot_${Date.now()}`,
            role: 'assistant',
            text: resp.response,
            timestamp: resp.created_at || new Date().toISOString(),
            source: 'pivot',
            generationId: resp.generationId,
            glanceAnchors: resp.glanceAnchors,
            deepDetails: resp.deepDetails,
            likelyFollowUps: resp.likelyFollowUps,
            targetLength: resp.answerLengthUsed,
            screenSeqUsed: resp.screenSeqUsed,
            screenWindowTitle: resp.screenWindowTitle,
            evidenceSources: resp.evidenceSources,
          })
        );
      }
    } finally {
      setIsGenerating(false);
    }
  };

  const handleOpenDebrief = async () => {
    setIsLoadingDebrief(true);
    try {
      const debrief = await window.electronAPI.generateSessionSummary?.();
      if (debrief) setDebriefModal(debrief);
    } finally {
      setIsLoadingDebrief(false);
    }
  };

  const handleRefreshScreen = async () => {
    setIsRefreshingScreen(true);
    try {
      const env = await window.electronAPI.refreshScreenContext?.(true);
      if (env) setScreenCtx(env);
    } finally {
      setIsRefreshingScreen(false);
    }
  };

  const handleSolveScreen = async (customPrompt?: string) => {
    const userLabel = customPrompt
      ? `${customPrompt} (${selectedLang})`
      : `Solve coding problem on screen (${selectedLang})`;
    isNearBottomRef.current = true;
    setMessages((prev) =>
      upsertChatMessages(prev, {
        id: `u_code_${Date.now()}`,
        role: 'user',
        text: userLabel,
        timestamp: new Date().toISOString(),
        source: 'coding',
      })
    );
    setIsSolvingCode(true);
    setStreamingCode('');

    try {
      const sol = await window.electronAPI.solveCodingScreen(selectedLang, customPrompt);
      setStreamingCode('');
      if (sol) {
        setMessages((prev) =>
          upsertChatMessages(prev, {
            id: `code_ws_${sol.screenshotId || sol.screenSeqUsed || sol.problemTitle || 'latest'}`,
            role: 'assistant',
            text:
              sol.spokenPitch ||
              `Solved ${sol.problemTitle || 'screen problem'} (${sol.timeComplexity}, ${sol.spaceComplexity}).`,
            timestamp: new Date().toISOString(),
            source: 'coding',
            screenSeqUsed: sol.screenSeqUsed,
            codingSolution: sol,
          })
        );
      }
    } catch (err: any) {
      setStreamingCode(`// Error: ${err?.message || String(err)}`);
    } finally {
      setIsSolvingCode(false);
    }
  };

  const handleToggleLaptopLoopback = async () => {
    try {
      const st = loopbackActive
        ? await window.electronAPI.stopAudioLoopback?.()
        : await window.electronAPI.startAudioLoopback?.();
      if (st) setLoopbackActive(Boolean(st.active));
    } catch {
      // ignore
    }
  };

  const handlePairPin = async () => {
    setPinError('');
    const bridge = (window as any).__ipBridge;
    const res = await bridge?.pairWithPin?.(pinInput);
    if (res?.success) {
      setPinRequired(false);
      void loadInitialState();
    } else {
      setPinError(res?.error || 'Invalid PIN');
    }
  };

  const isStale = !screenCtx || freshnessSec > 18 || !wsConnected;

  const extractedPreviewText = useMemo(() => {
    if (!screenCtx) return 'No screen context captured yet.';
    const blocks: string[] = [];
    if (screenCtx.editor_context) {
      blocks.push(
        `[VERIFIED EDITOR: ${screenCtx.editor_context.file_name} (${screenCtx.editor_context.language_id})]\n${screenCtx.editor_context.full_text}`
      );
    }
    if (screenCtx.detected_regions?.length) {
      screenCtx.detected_regions.forEach((r) => {
        blocks.push(`[REGION ${r.region_id} | ${r.role_hint} | ${r.text_source}]\n${r.formatted_text}`);
      });
    }
    return blocks.join('\n\n') || screenCtx.uia_text || 'No readable text extracted.';
  }, [screenCtx]);

  // Parse live streaming preview fields cleanly before coach_done arrives
  const streamGlance = useMemo(() => {
    const m = streamingText.match(/GLANCE:\s*([\s\S]*?)(?=SPOKEN:|$)/i);
    if (!m) return [];
    return m[1]
      .split(/\r?\n/)
      .map((l) => l.replace(/^[\-\*•\d\.]+\s*/, '').trim())
      .filter((l) => l.length > 2)
      .slice(0, 3);
  }, [streamingText]);

  const streamSpoken = useMemo(() => {
    if (!streamingText) return '';
    const m = streamingText.match(/SPOKEN:\s*([\s\S]*?)(?=(?:DEEP_DETAILS:|FOLLOW_UPS:)|$)/i);
    const raw = m ? m[1] : streamingText.split(/(?:DEEP_DETAILS:|FOLLOW_UPS:)/i)[0];
    return raw.trim();
  }, [streamingText]);

  if (pinRequired) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#06070d] p-6">
        <div className="w-full max-w-sm rounded-2xl border border-indigo-500/30 bg-[#0d101c]/90 p-6 space-y-4 shadow-2xl">
          <h1 className="text-lg font-bold text-slate-100">Pair Mobile Companion</h1>
          <p className="text-xs text-slate-400">
            Enter the 6-digit PIN shown on your laptop InterviewPilot console to unlock secure LAN access.
          </p>
          <input
            type="text"
            inputMode="numeric"
            maxLength={6}
            value={pinInput}
            onChange={(e) => setPinInput(e.target.value)}
            placeholder="6-digit PIN"
            className="input-field w-full text-center font-mono text-xl tracking-widest"
          />
          {pinError && <p className="text-xs text-red-400">{pinError}</p>}
          <button onClick={handlePairPin} className="btn-primary w-full py-2.5 text-sm font-semibold">
            Connect Securely
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className="fixed inset-0 flex h-[100dvh] w-screen flex-col overflow-hidden bg-[#05060b] text-slate-100"
      style={flip180 ? { transform: 'rotate(180deg)', transformOrigin: 'center center' } : undefined}
    >
      {/* A. Slim Futuristic Glass Header */}
      <header className="shrink-0 z-30 border-b border-white/10 bg-[#090b14]/95 px-3 py-2 backdrop-blur-xl">
        <div className="flex items-center justify-between gap-2">
          {/* Tappable Self-Healing Connection Pill */}
          <button
            type="button"
            onClick={() => void handleManualReconnect()}
            className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition-all active:scale-95 min-w-0 ${
              wsConnected
                ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
                : 'border-amber-500/50 bg-amber-500/15 text-amber-200 animate-pulse'
            }`}
            title="Tap to force instant WebSocket reconnect & sync"
          >
            <span
              className={`h-2 w-2 rounded-full shrink-0 ${
                wsConnected ? 'bg-emerald-400' : 'bg-amber-400'
              }`}
            />
            <span className="truncate">
              {isManualReconnecting
                ? 'Syncing...'
                : wsConnected
                ? `${sessionInfo?.bindMode === 'usb_localhost' ? 'USB Live' : 'LAN Live'}`
                : 'Reconnect ↻'}
            </span>
          </button>

          {/* Turn State Pill */}
          <span
            className={`truncate rounded-full px-2.5 py-0.5 text-[10px] font-bold ${
              turnState?.phase === 'BARGE_IN_DETECTED'
                ? 'bg-red-500/25 text-red-200 border border-red-400/40 animate-pulse'
                : turnState?.phase === 'CANDIDATE_ANSWERING'
                ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                : turnState?.phase === 'AI_GENERATING'
                ? 'bg-purple-500/20 text-purple-200 border border-purple-400/30'
                : turnState?.phase === 'PINNED'
                ? 'bg-amber-500/20 text-amber-200 border border-amber-400/30'
                : 'bg-white/5 text-slate-300 border border-white/10'
            }`}
          >
            {turnState?.phase === 'BARGE_IN_DETECTED'
              ? '⚡ Barge-In'
              : turnState?.phase === 'CANDIDATE_ANSWERING'
              ? `🗣️ ${Math.floor(speakElapsedSec / 60)}:${String(speakElapsedSec % 60).padStart(2, '0')}`
              : turnState?.phase === 'AI_GENERATING'
              ? '🧠 Thinking'
              : turnState?.phase === 'PINNED'
              ? '📌 Pinned'
              : '👂 Listening'}
          </span>

          {/* Quick Header Actions */}
          <div className="flex items-center gap-1 shrink-0">
            <button
              onClick={toggleFlip180}
              className={`rounded-lg border px-1.5 py-1 text-[10px] font-bold active:scale-95 transition-colors ${
                flip180
                  ? 'border-purple-400 bg-purple-600/40 text-purple-100'
                  : 'border-white/15 bg-white/5 text-slate-300'
              }`}
              title="Flip HUD 180 degrees for upside-down USB charging port orientation"
            >
              180°
            </button>
            <button
              onClick={() => void handleNewChat()}
              className="rounded-lg border border-white/15 bg-white/5 px-2 py-1 text-[10px] font-bold text-slate-200 active:scale-95"
              title="Start a clean new conversation thread"
            >
              + New
            </button>
            <button
              onClick={() => void handleOpenDebrief()}
              disabled={isLoadingDebrief}
              className="rounded-lg border border-sky-500/35 bg-sky-500/15 px-2 py-1 text-[10px] font-bold text-sky-200 disabled:opacity-50"
              title="Session Review & 7-Dim Quality Coach"
            >
              {isLoadingDebrief ? '⏳' : '📊'}
            </button>
            <button
              onClick={() => setShowControlsDrawer((v) => !v)}
              className={`rounded-lg border px-2 py-1 text-[10px] font-bold transition-colors ${
                showControlsDrawer
                  ? 'border-indigo-400 bg-indigo-500/25 text-indigo-200'
                  : 'border-white/15 bg-white/5 text-slate-300'
              }`}
              title="Toggle Mode, Answer Length, Speaker Attribution & Settings"
            >
              ⚙️
            </button>
          </div>
        </div>

        {/* Collapsible Mode / Length / Memory Drawer */}
        {showControlsDrawer && (
          <div className="mt-2 space-y-2 border-t border-white/10 pt-2 text-[10px]">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex items-center gap-1">
                {(
                  [
                    ['general', '💼 General'],
                    ['coding', '💻 Code'],
                    ['system_design', '🏗️ Sys'],
                    ['viva', '🎓 Viva'],
                  ] as Array<[InterviewMode, string]>
                ).map(([mKey, mLabel]) => (
                  <button
                    key={mKey}
                    onClick={() => void handleSetMode(mKey)}
                    className={`rounded-md px-2 py-0.5 font-bold ${
                      (turnState?.interviewMode || 'general') === mKey
                        ? 'bg-indigo-600 text-white'
                        : 'bg-white/5 text-slate-400'
                    }`}
                  >
                    {mLabel}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1">
                {(
                  [
                    ['auto', 'Auto'],
                    ['quick', '15s'],
                    ['normal', '45s'],
                    ['deep', '90s'],
                  ] as Array<[AnswerLengthMode, string]>
                ).map(([lKey, lLabel]) => (
                  <button
                    key={lKey}
                    onClick={() => void handleSetLengthMode(lKey)}
                    className={`rounded-md px-1.5 py-0.5 font-bold ${
                      (turnState?.answerLengthMode || 'auto') === lKey
                        ? 'bg-purple-600 text-white'
                        : 'bg-white/5 text-slate-400'
                    }`}
                  >
                    {lLabel}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-1.5 text-[9px] text-slate-400">
              <div className="flex flex-wrap items-center gap-1">
                {sessionInfo?.sessionId && (
                  <span className="rounded bg-white/5 px-1.5 py-0.5 font-mono text-slate-300">
                    {sessionInfo.sessionId}
                  </span>
                )}
                {turnState?.memory?.activeProject && (
                  <span className="rounded bg-indigo-500/20 px-1.5 py-0.5 font-semibold text-indigo-200">
                    🧠 {turnState.memory.activeProject}
                  </span>
                )}
                {turnState?.lastSpeakerAttribution && (
                  <span
                    className="rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-sky-300"
                    title={turnState.lastSpeakerAttribution.reason}
                  >
                    {turnState.lastSpeakerAttribution.speaker}{' '}
                    {Math.round(turnState.lastSpeakerAttribution.confidence * 100)}%
                  </span>
                )}
                <span>WakeLock: {wakeLockStatus}</span>
              </div>
              <div className="flex items-center gap-1">
                {(
                  [
                    ['hybrid_free', '⚡ Hybrid ASR'],
                    ['local_whisper', '💻 Local Free'],
                    ['groq_cloud', '☁️ Cloud ASR'],
                  ] as const
                ).map(([aKey, aLabel]) => (
                  <button
                    key={aKey}
                    onClick={() => void handleSetAsrMode(aKey)}
                    className={`rounded px-1.5 py-0.5 font-semibold ${
                      asrMode === aKey
                        ? 'bg-emerald-500/25 text-emerald-200 border border-emerald-400/40'
                        : 'bg-white/5 text-slate-400'
                    }`}
                    title="Switch speech-to-text engine (Hybrid Free / 100% Local Offline / Cloud)"
                  >
                    {aLabel}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => void toggleFullscreen()}
                  className={`rounded px-2 py-0.5 font-semibold ${
                    isFullscreen ? 'bg-emerald-500/25 text-emerald-200' : 'bg-white/10 text-slate-200'
                  }`}
                >
                  {isFullscreen ? '⛶ Exit Full' : '⛶ Full'}
                </button>
                <button
                  onClick={() => setHapticsEnabled((v) => !v)}
                  className={`rounded px-1.5 py-0.5 font-semibold ${
                    hapticsEnabled ? 'bg-purple-500/20 text-purple-200' : 'bg-white/5 text-slate-500'
                  }`}
                >
                  📳 {hapticsEnabled ? 'On' : 'Off'}
                </button>
                <button
                  onClick={() => navigate('/interview')}
                  className="rounded bg-white/10 px-2 py-0.5 font-semibold text-slate-200"
                >
                  Full View
                </button>
              </div>
            </div>
          </div>
        )}

        {/* B. Compact Live Screen Context Bar */}
        <div
          className={`mt-2 flex items-center gap-2 rounded-xl border px-2 py-1.5 transition-colors ${
            isStale
              ? 'border-amber-500/40 bg-amber-950/15'
              : 'border-emerald-500/25 bg-[#0e1320]/80'
          }`}
        >
          <button
            type="button"
            onClick={() => screenCtx && setShowZoomModal(true)}
            className="relative h-9 w-16 shrink-0 overflow-hidden rounded-md border border-white/15 bg-black"
            title="Tap to zoom laptop screen"
          >
            {screenCtx?.screenshot?.thumbnail_data_url ? (
              <img
                src={screenCtx.screenshot.thumbnail_data_url}
                alt="Laptop screen"
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="flex h-full items-center justify-center text-[9px] text-slate-500">
                No Screen
              </div>
            )}
            {screenCtx && (
              <span className="absolute bottom-0 right-0 rounded-tl bg-black/85 px-1 font-mono text-[8px] text-emerald-300">
                #{screenCtx.sequence_id}
              </span>
            )}
          </button>

          <div className="min-w-0 flex-1">
            <div className="truncate text-[11px] font-semibold text-slate-100">
              {screenCtx?.active_window?.title || 'Waiting for laptop screen capture...'}
            </div>
            <div className="flex items-center gap-1.5 text-[9px] text-slate-400">
              <span className={isStale ? 'text-amber-300' : 'text-emerald-300'}>
                {screenCtx ? `${freshnessSec}s ago` : 'Idle'}
              </span>
              {screenCtx?.editor_context ? (
                <span className="text-indigo-300">· VS Code Verified</span>
              ) : screenCtx ? (
                <span>· OCR {screenCtx.processing_time_ms}ms</span>
              ) : null}
              {turnState?.memory?.activeProject && (
                <span className="truncate text-indigo-300">· {turnState.memory.activeProject}</span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              onClick={handleRefreshScreen}
              disabled={isRefreshingScreen}
              className="rounded-lg bg-white/10 px-2 py-1 text-[10px] font-semibold text-slate-200 active:scale-95 disabled:opacity-50"
              title="Refresh screen frame & OCR"
            >
              {isRefreshingScreen ? '⏳' : '↻'}
            </button>
            <button
              onClick={() => setShowExtractedDrawer((v) => !v)}
              className={`rounded-lg px-2 py-1 text-[10px] font-semibold active:scale-95 ${
                showExtractedDrawer
                  ? 'bg-indigo-500/30 text-indigo-200'
                  : 'bg-white/10 text-slate-300'
              }`}
              title="Inspect extracted OCR / editor text"
            >
              OCR
            </button>
          </div>
        </div>

        {showExtractedDrawer && (
          <pre className="mt-1.5 max-h-36 overflow-auto rounded-lg border border-white/10 bg-black/85 p-2 font-mono text-[10px] leading-relaxed text-slate-300 whitespace-pre-wrap">
            {extractedPreviewText}
          </pre>
        )}

        {/* Uncertain Hold Recovery Banner */}
        {turnState?.uncertainPendingText && (
          <div className="mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-amber-400/40 bg-amber-500/15 px-2.5 py-1 text-[10px] text-amber-200">
            <span className="truncate">⚠️ Heard: "{turnState.uncertainPendingText}"</span>
            <button
              onClick={() => void askQuestion(turnState.uncertainPendingText || '')}
              className="shrink-0 rounded bg-amber-500 px-2 py-0.5 font-bold text-black"
            >
              Answer It
            </button>
          </div>
        )}
      </header>

      {/* C. Scrolling ChatGPT-Style Conversation Thread */}
      <main
        ref={scrollContainerRef}
        onScroll={handleFeedScroll}
        className="relative flex-1 overflow-y-auto px-3 py-3 space-y-3"
      >
        {/* Live Incremental Captions Banner */}
        {(audio.interimText || transcriptEvent) && (
          <div className="rounded-xl border border-sky-500/30 bg-sky-950/25 px-3 py-1.5 text-[11px] text-sky-200 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span className="h-2 w-2 rounded-full bg-sky-400 animate-ping shrink-0" />
              <span className="truncate italic">
                "{audio.interimText || transcriptEvent?.text}"
              </span>
            </div>
            {transcriptEvent && (
              <span className="shrink-0 rounded bg-sky-500/20 px-1.5 py-0.5 font-mono text-[9px] text-sky-300">
                {transcriptEvent.state}
              </span>
            )}
          </div>
        )}

        {/* Empty State Hero */}
        {messages.length === 0 && !isGenerating && !isSolvingCode && (
          <div className="flex flex-col items-center justify-center py-8 text-center space-y-4">
            <div className="rounded-2xl border border-indigo-500/25 bg-gradient-to-br from-indigo-950/50 via-[#0d101c] to-purple-950/40 px-5 py-5 max-w-sm space-y-2 shadow-lg">
              <div className="text-xs font-bold uppercase tracking-widest text-indigo-300">
                InterviewPilot · Neural HUD
              </div>
              <p className="text-xs leading-relaxed text-slate-300">
                Ask anything, speak via mic/system audio, or tap Solve — every turn remembers
                your conversation &amp; live laptop screen automatically.
              </p>
            </div>
            <div className="grid grid-cols-1 gap-2 w-full max-w-sm">
              {[
                "Explain what's currently visible on my laptop screen",
                'Walk me through OpportunityOS architecture and tradeoffs',
                'How does AFTERNET discover offline peers securely?',
              ].map((starter) => (
                <button
                  key={starter}
                  onClick={() => void askQuestion(starter)}
                  className="rounded-xl border border-white/10 bg-[#0d101c]/90 px-3.5 py-2.5 text-left text-xs text-slate-200 hover:border-indigo-400/50 active:scale-[0.99] transition-all"
                >
                  {starter} →
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Rendered Message Feed */}
        {messages.map((msg) => {
          if (msg.role === 'user') {
            return (
              <div key={msg.id} className="flex justify-end">
                <div className="max-w-[85%] rounded-2xl rounded-br-sm border border-indigo-400/30 bg-gradient-to-br from-indigo-600/90 to-purple-700/85 px-3.5 py-2.5 text-[13px] leading-relaxed text-white shadow-md">
                  {msg.source && msg.source !== 'typed' && (
                    <div className="mb-1 text-[9px] font-bold uppercase tracking-wider text-indigo-100/80">
                      {msg.source === 'voice_bargein'
                        ? '⚡ Interviewer Barge-In'
                        : msg.source === 'voice_interviewer'
                        ? '🎙️ Interviewer Voice'
                        : msg.source === 'coding'
                        ? '📸 Coding Request'
                        : '🎯 Pivot'}
                    </div>
                  )}
                  <div className="whitespace-pre-wrap">{msg.text}</div>
                </div>
              </div>
            );
          }

          // Assistant Coding Card
          if (msg.codingSolution) {
            const sol = msg.codingSolution;
            return (
              <div key={msg.id} className="flex justify-start">
                <div className="w-full rounded-2xl rounded-bl-sm border border-emerald-500/35 bg-[#0c1418]/90 p-3.5 space-y-2.5 shadow-lg">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="truncate text-xs font-bold text-emerald-300">
                        {sol.problemTitle || 'Coding Solution'}
                      </div>
                      <div className="text-[10px] font-mono text-slate-400">
                        {sol.screenSeqUsed ? `📸 Seq #${sol.screenSeqUsed} · ` : ''}
                        {sol.timeComplexity} · {sol.spaceComplexity}
                      </div>
                    </div>
                    {sol.code && (
                      <button
                        onClick={() => {
                          navigator.clipboard?.writeText(sol.code);
                          setCopiedId(msg.id);
                          setTimeout(() => setCopiedId(null), 1600);
                        }}
                        className="shrink-0 rounded-lg bg-emerald-600/30 px-2.5 py-1 text-[10px] font-bold text-emerald-200"
                      >
                        {copiedId === msg.id ? '✓ Copied' : '📋 Copy'}
                      </button>
                    )}
                  </div>
                  {sol.spokenPitch && (
                    <div className="rounded-xl border border-sky-500/25 bg-sky-950/25 p-2.5 text-xs leading-relaxed text-sky-100">
                      <span className="font-bold text-sky-300">30s Pitch: </span>
                      {sol.spokenPitch}
                    </div>
                  )}
                  {sol.code && (
                    <pre className="max-h-72 overflow-auto rounded-xl border border-white/10 bg-black p-3 font-mono text-[11px] leading-relaxed text-slate-200">
                      <code>{sol.code}</code>
                    </pre>
                  )}
                </div>
              </div>
            );
          }

          // Assistant Coach Message Bubble
          const isDeepOpen = Boolean(expandedDeepIds[msg.id]);
          const isEvidenceOpen = Boolean(expandedEvidenceIds[msg.id]);
          const isLatestAssistant = msg.id === latestAssistantId;

          return (
            <div
              key={msg.id}
              ref={isLatestAssistant && !isGenerating && !isSolvingCode ? latestResponseTopRef : undefined}
              className="flex justify-start"
            >
              <div className="w-full rounded-2xl rounded-bl-sm border border-white/10 bg-[#0d101b]/95 p-3.5 space-y-2.5 shadow-lg">
                {/* Provenance + Length + Claim Badge */}
                <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-white/10 pb-2">
                  <div className="flex flex-wrap items-center gap-1">
                    {msg.screenSeqUsed ? (
                      <span className="rounded-md bg-emerald-500/15 px-2 py-0.5 font-mono text-[9px] text-emerald-300">
                        📸 Screen #{msg.screenSeqUsed}
                      </span>
                    ) : (
                      <span className="rounded-md bg-purple-500/15 px-2 py-0.5 text-[9px] text-purple-200">
                        📚 RAG Grounded
                      </span>
                    )}
                    {msg.targetLength && (
                      <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 font-mono text-[9px] uppercase text-indigo-300">
                        {msg.targetLength}
                      </span>
                    )}
                  </div>

                  {msg.claimCheck && (
                    <span
                      className={`rounded-md px-2 py-0.5 text-[9px] font-semibold ${
                        msg.claimCheck.overallStatus === 'SUPPORTED'
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : msg.claimCheck.overallStatus === 'CHECKING'
                          ? 'bg-sky-500/15 text-sky-300 animate-pulse'
                          : msg.claimCheck.overallStatus === 'PARTIALLY_SUPPORTED'
                          ? 'bg-amber-500/20 text-amber-300'
                          : msg.claimCheck.overallStatus === 'UNSUPPORTED'
                          ? 'bg-red-500/25 text-red-200 border border-red-500/40'
                          : 'bg-slate-600/30 text-slate-300'
                      }`}
                    >
                      {msg.claimCheck.summaryBadge}
                    </span>
                  )}
                </div>

                {/* 3-Second Glance Anchors */}
                {msg.glanceAnchors && msg.glanceAnchors.length > 0 && (
                  <div className="rounded-xl border border-purple-500/25 bg-purple-950/20 p-2.5">
                    <div className="mb-1 flex items-center justify-between text-[9px] font-bold uppercase tracking-wider text-purple-300">
                      <span>⚡ 3-Sec Glance Anchors</span>
                      {isLatestAssistant &&
                        turnState?.coveredAnchors &&
                        turnState.coveredAnchors.length > 0 && (
                          <span className="font-mono text-emerald-300">
                            {turnState.coveredAnchors.filter(Boolean).length}/
                            {msg.glanceAnchors.length} hit
                          </span>
                        )}
                    </div>
                    <ul className="space-y-1">
                      {msg.glanceAnchors.map((g, i) => {
                        const hit =
                          isLatestAssistant && Boolean(turnState?.coveredAnchors?.[i]);
                        return (
                          <li
                            key={i}
                            className={`text-xs font-semibold flex items-start gap-1.5 ${
                              hit ? 'text-emerald-300' : 'text-slate-100'
                            }`}
                          >
                            <span className={hit ? 'text-emerald-400' : 'text-purple-400'}>
                              {hit ? '✓' : '•'}
                            </span>
                            <span className={hit ? 'line-through decoration-emerald-400/60' : ''}>
                              {g}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                )}

                {/* Natural Spoken Script */}
                <div className="text-[14px] leading-relaxed text-slate-100 whitespace-pre-wrap">
                  {msg.text}
                </div>

                {/* Collapsible Deep Technical Details */}
                {msg.deepDetails && (
                  <div className="rounded-xl border border-indigo-500/25 bg-indigo-950/20 p-2">
                    <button
                      onClick={() =>
                        setExpandedDeepIds((prev) => ({ ...prev, [msg.id]: !prev[msg.id] }))
                      }
                      className="flex w-full items-center justify-between text-[10px] font-bold uppercase tracking-wider text-indigo-300"
                    >
                      <span>🔬 Deep Technical Details</span>
                      <span>{isDeepOpen ? 'Hide ▲' : 'Expand ▼'}</span>
                    </button>
                    {isDeepOpen && (
                      <div className="mt-2 whitespace-pre-wrap text-xs leading-relaxed text-indigo-100">
                        {msg.deepDetails}
                      </div>
                    )}
                  </div>
                )}

                {/* Tappable Anticipated Follow-Up Chips */}
                {msg.likelyFollowUps && msg.likelyFollowUps.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[9px] font-bold uppercase text-slate-400">Next:</span>
                    {msg.likelyFollowUps.map((fq, idx) => {
                      const promptText = cleanFollowUpPrompt(fq);
                      return (
                        <button
                          key={idx}
                          onClick={() => void askQuestion(promptText)}
                          className="rounded-xl border border-sky-500/30 bg-sky-950/30 px-2.5 py-1 text-left text-[10px] text-sky-200 active:scale-95"
                        >
                          {promptText}
                        </button>
                      );
                    })}
                  </div>
                )}

                {/* Quick Pivot Row on Latest Assistant Bubble */}
                {isLatestAssistant && !isGenerating && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-white/10">
                    {(
                      [
                        ['shorter', '🎯 30s'],
                        ['deeper', '🔬 Deeper'],
                        ['star', '⭐ STAR'],
                        ['followups', '❓ Follow-Ups'],
                      ] as Array<[AnswerPivotAction, string]>
                    ).map(([act, label]) => (
                      <button
                        key={act}
                        onClick={() => void handlePivot(act)}
                        className="rounded-lg border border-white/10 bg-white/5 px-2 py-1 text-[10px] font-bold text-slate-200 active:scale-95"
                      >
                        {label}
                      </button>
                    ))}
                    <button
                      onClick={() => void handleTogglePin()}
                      className={`rounded-lg border px-2 py-1 text-[10px] font-bold active:scale-95 ${
                        turnState?.isPinned
                          ? 'border-amber-400 bg-amber-500/25 text-amber-200'
                          : 'border-white/10 bg-white/5 text-slate-300'
                      }`}
                    >
                      {turnState?.isPinned ? '📌 Pinned' : '📌 Pin'}
                    </button>
                  </div>
                )}

                {/* Claim Checker Warning Notes */}
                {msg.claimCheck?.notes && msg.claimCheck.notes.length > 0 && (
                  <div className="rounded-lg border border-amber-500/30 bg-amber-950/25 p-2 text-[10px] text-amber-200">
                    {msg.claimCheck.notes.map((n, idx) => (
                      <p key={idx}>⚠️ {n}</p>
                    ))}
                  </div>
                )}

                {/* Collapsible Evidence Chunks Drawer */}
                {msg.evidenceSources && msg.evidenceSources.length > 0 && (
                  <div>
                    <button
                      onClick={() =>
                        setExpandedEvidenceIds((prev) => ({ ...prev, [msg.id]: !prev[msg.id] }))
                      }
                      className="text-[10px] font-semibold text-slate-400 underline"
                    >
                      {isEvidenceOpen
                        ? 'Hide Evidence Used'
                        : `Inspect ${msg.evidenceSources.length} Evidence Chunks`}
                    </button>
                    {isEvidenceOpen && (
                      <div className="mt-1.5 space-y-1.5">
                        {msg.evidenceSources.map((ev) => (
                          <div
                            key={ev.id}
                            className="rounded-lg border border-white/10 bg-black/50 p-2 text-[10px]"
                          >
                            <div className="flex items-center justify-between gap-1 font-bold text-slate-300">
                              <span className="truncate">{ev.sectionTitle || ev.source}</span>
                              <div className="flex items-center gap-1 shrink-0">
                                {ev.evidenceCategory && (
                                  <span className="rounded bg-indigo-500/20 px-1.5 py-0.5 font-mono text-[8px] text-indigo-200">
                                    {ev.evidenceCategory}
                                  </span>
                                )}
                                {ev.ownershipBoundary && (
                                  <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[8px] text-emerald-300">
                                    {ev.ownershipBoundary}
                                  </span>
                                )}
                              </div>
                            </div>
                            <p className="mt-1 text-slate-400">{ev.excerpt}...</p>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}

        {/* Live Streaming Assistant Bubble */}
        {isGenerating && (
          <div ref={latestResponseTopRef} className="flex justify-start">
            <div className="w-full rounded-2xl rounded-bl-sm border border-indigo-400/35 bg-[#0e1222]/95 p-3.5 space-y-2.5 shadow-xl">
              <div className="flex items-center justify-between text-[10px] text-indigo-300">
                <span className="font-bold">🧠 Generating Response...</span>
                {streamingScreenSeq && (
                  <span className="font-mono text-emerald-300">📸 Screen #{streamingScreenSeq}</span>
                )}
              </div>
              {streamGlance.length > 0 && (
                <ul className="rounded-xl border border-purple-500/25 bg-purple-950/20 p-2 space-y-1 text-xs text-purple-100">
                  {streamGlance.map((g, i) => (
                    <li key={i}>• {g}</li>
                  ))}
                </ul>
              )}
              <div className="text-[14px] leading-relaxed text-slate-100 whitespace-pre-wrap">
                {streamSpoken || 'Thinking with RAG & screen context...'}
                <span className="ml-1 inline-block h-3.5 w-1.5 animate-pulse bg-indigo-400 align-middle" />
              </div>
            </div>
          </div>
        )}

        {/* Live Coding Streaming Bubble */}
        {isSolvingCode && (
          <div ref={!isGenerating ? latestResponseTopRef : undefined} className="flex justify-start">
            <div className="w-full rounded-2xl rounded-bl-sm border border-emerald-500/35 bg-[#0a1314]/95 p-3.5 space-y-2">
              <div className="text-xs font-bold text-emerald-300">
                ⚡ Solving Laptop Screen ({selectedLang})...
              </div>
              <pre className="max-h-60 overflow-auto rounded-xl border border-white/10 bg-black p-2.5 font-mono text-[11px] text-slate-200">
                <code>{streamingCode || '// Analyzing problem & constraints...'}</code>
              </pre>
            </div>
          </div>
        )}

        {/* Teleprompter breathing room so even 1-line streaming responses scroll cleanly to top */}
        <div className="min-h-[68dvh] shrink-0" aria-hidden="true" />
        <div ref={chatEndRef} className="h-2" />
      </main>

      {/* Floating Scroll-To-Latest Button */}
      {showScrollBottom && (
        <button
          onClick={() => (latestResponseTopRef.current ? scrollToResponseStart(true) : scrollToBottom(true))}
          className="fixed bottom-28 right-4 z-40 rounded-full border border-indigo-400/50 bg-[#121629]/95 px-3 py-1.5 text-[11px] font-bold text-indigo-200 shadow-xl backdrop-blur-md active:scale-95"
        >
          ↑ Read Latest
        </button>
      )}

      {/* D. ChatGPT-Style Bottom Composer + Compact Action Dock */}
      <footer className="shrink-0 z-30 border-t border-white/10 bg-[#080a12]/95 px-2.5 pt-2 pb-2.5 backdrop-blur-xl space-y-2">
        <div className="flex items-center gap-1.5 rounded-2xl border border-white/15 bg-[#111524] px-2.5 py-1.5 focus-within:border-indigo-400/70 transition-colors">
          <input
            type="text"
            value={questionInput}
            readOnly={flip180}
            inputMode={flip180 ? 'none' : 'text'}
            onClick={() => {
              if (flip180) setShowVirtualKeyboard(true);
            }}
            onFocus={() => {
              if (flip180) setShowVirtualKeyboard(true);
            }}
            onChange={(e) => {
              if (!flip180) setQuestionInput(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                setShowVirtualKeyboard(false);
                void askQuestion(questionInput);
              }
            }}
            placeholder={flip180 ? 'Tap to type on 180° keyboard...' : 'Message InterviewPilot...'}
            className="flex-1 bg-transparent py-1 text-[13px] text-slate-100 placeholder:text-slate-500 focus:outline-none"
          />
          {flip180 && (
            <button
              type="button"
              onClick={() => setShowVirtualKeyboard((v) => !v)}
              className={`shrink-0 rounded-lg px-2 py-1 text-[10px] font-bold border ${
                showVirtualKeyboard
                  ? 'border-indigo-400 bg-indigo-500/30 text-indigo-100'
                  : 'border-white/15 bg-white/5 text-slate-300'
              }`}
              title="Toggle built-in 180° upside-down keyboard"
            >
              ⌨️
            </button>
          )}
          <button
            type="button"
            onClick={() => setScreenMode((m) => (m === 'auto' ? 'force' : 'auto'))}
            className={`shrink-0 rounded-lg px-2 py-1 text-[9px] font-bold border ${
              screenMode === 'force'
                ? 'border-emerald-400/60 bg-emerald-500/20 text-emerald-300'
                : 'border-white/10 bg-white/5 text-slate-400'
            }`}
            title="Auto attaches screen on reference; Force always sends live screen"
          >
            📺 {screenMode === 'force' ? 'FORCE' : 'AUTO'}
          </button>
          <button
            type="button"
            onClick={() => {
              setShowVirtualKeyboard(false);
              void askQuestion(questionInput);
            }}
            disabled={!questionInput.trim() || isGenerating}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-tr from-indigo-500 to-purple-600 text-sm font-bold text-white shadow-md disabled:opacity-40 active:scale-95"
            title="Send prompt"
          >
            ↑
          </button>
        </div>

        <div className="grid grid-cols-5 gap-1.5">
          <button
            onClick={() => (audio.isListening ? audio.stopListening() : void audio.startListening())}
            className={`rounded-xl py-1.5 text-[10px] font-bold transition-all active:scale-95 ${
              audio.isListening
                ? 'bg-red-500/90 text-white'
                : 'bg-white/5 text-slate-200 border border-white/10'
            }`}
          >
            {audio.isListening ? '⏹ Mic' : '🎙️ Mic'}
          </button>
          <button
            onClick={() => void handleToggleLaptopLoopback()}
            title={
              sessionInfo?.audioLoopback?.active
                ? `Channel A WASAPI Loopback active: ${sessionInfo.audioLoopback.deviceName}`
                : sessionInfo?.audioLoopback?.reconnecting
                ? 'Channel A WASAPI Loopback reconnecting...'
                : `Channel A inactive (${sessionInfo?.audioLoopback?.lastError || 'tap to start WASAPI loopback'})`
            }
            className={`rounded-xl py-1.5 text-[10px] font-bold transition-all active:scale-95 ${
              loopbackActive
                ? 'bg-sky-500 text-white'
                : sessionInfo?.audioLoopback?.reconnecting
                ? 'bg-amber-500/80 text-black animate-pulse'
                : 'bg-red-950/50 text-amber-200 border border-amber-500/40'
            }`}
          >
            {loopbackActive
              ? '🎧 Ch-A'
              : sessionInfo?.audioLoopback?.reconnecting
              ? '🎧 Sync'
              : '⚠️ Sys Off'}
          </button>
          <button
            onClick={() => void handleSolveScreen()}
            disabled={isSolvingCode}
            className="rounded-xl bg-emerald-600/85 py-1.5 text-[10px] font-bold text-white active:scale-95 disabled:opacity-50"
          >
            📸 Solve
          </button>
          <button
            onClick={() => void handleSolveScreen('Debug any error or bug visible on screen and fix it cleanly.')}
            disabled={isSolvingCode}
            className="rounded-xl bg-amber-600/85 py-1.5 text-[10px] font-bold text-white active:scale-95 disabled:opacity-50"
          >
            🐛 Debug
          </button>
          <select
            value={selectedLang}
            onChange={(e) => setSelectedLang(e.target.value)}
            className="rounded-xl border border-white/10 bg-white/5 px-1 py-1.5 text-[10px] font-semibold text-slate-200 text-center"
          >
            <option value="python">Python</option>
            <option value="typescript">TS</option>
            <option value="cpp">C++</option>
            <option value="java">Java</option>
            <option value="go">Go</option>
          </select>
        </div>

        {flip180 && showVirtualKeyboard && (
          <FlippedVirtualKeyboard
            onKey={(ch) => setQuestionInput((prev) => prev + ch)}
            onBackspace={() => setQuestionInput((prev) => prev.slice(0, -1))}
            onClear={() => setQuestionInput('')}
            onSend={() => {
              setShowVirtualKeyboard(false);
              void askQuestion(questionInput);
            }}
            onClose={() => setShowVirtualKeyboard(false)}
            canSend={Boolean(questionInput.trim()) && !isGenerating}
          />
        )}
      </footer>

      {/* Fullscreen Screenshot Zoom Modal */}
      {showZoomModal && screenCtx && (
        <div
          className="fixed inset-0 z-50 flex flex-col bg-black/95 p-3"
          onClick={() => setShowZoomModal(false)}
        >
          <div className="flex items-center justify-between pb-2 text-xs text-slate-300">
            <span className="font-mono">
              Screen Seq #{screenCtx.sequence_id} · {screenCtx.active_window.title}
            </span>
            <button className="rounded-lg bg-surface-200 px-3 py-1 font-bold">✕ Close</button>
          </div>
          <div className="flex-1 overflow-auto flex items-center justify-center">
            <img
              src={`${window.location.origin}${screenCtx.screenshot.frame_endpoint}${
                (window as any).__ipBridge?.getToken?.()
                  ? `?token=${encodeURIComponent((window as any).__ipBridge.getToken())}`
                  : ''
              }`}
              onError={(e) => {
                (e.currentTarget as HTMLImageElement).src = screenCtx.screenshot.thumbnail_data_url;
              }}
              alt="Full laptop screen"
              className="max-h-full max-w-full object-contain rounded border border-surface-300/40"
            />
          </div>
        </div>
      )}

      {/* Session Debrief Modal */}
      {debriefModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-4"
          onClick={() => setDebriefModal(null)}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-white/15 bg-[#0d0d16] p-4 space-y-3 text-slate-100 max-h-[85vh] overflow-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-white/10 pb-2">
              <h2 className="text-sm font-bold text-sky-300">📊 Interview Session Debrief</h2>
              <button
                onClick={() => setDebriefModal(null)}
                className="rounded bg-white/10 px-2.5 py-1 text-xs font-bold"
              >
                ✕ Close
              </button>
            </div>
            <div className="grid grid-cols-3 gap-2 text-center font-mono text-[11px]">
              <div className="rounded-lg bg-white/5 p-2">
                <div className="text-base font-bold text-white">{debriefModal.totalQuestions}</div>
                <div className="text-slate-400">Questions</div>
              </div>
              <div className="rounded-lg bg-white/5 p-2">
                <div className="text-base font-bold text-amber-300">{debriefModal.bargeInsHandled}</div>
                <div className="text-slate-400">Barge-Ins</div>
              </div>
              <div className="rounded-lg bg-white/5 p-2">
                <div className="text-base font-bold text-emerald-300">{debriefModal.anchorCoveragePercent}%</div>
                <div className="text-slate-400">Anchors Hit</div>
              </div>
            </div>
            <p className="text-xs leading-relaxed text-slate-200">{debriefModal.summary}</p>
            {(debriefModal.qualityCoach || liveQuality) && (() => {
              const qc = (debriefModal.qualityCoach || liveQuality)!;
              const rows: Array<[string, string, string]> = [
                ['Relevance', qc.relevance.label, qc.relevance.note],
                ['Tech Correctness', qc.technicalCorrectness.label, qc.technicalCorrectness.note],
                ['Clarity', qc.clarity.label, qc.clarity.note],
                ['Evidence', qc.evidence.label, qc.evidence.note],
                ['Completeness', qc.completeness.label, qc.completeness.note],
                ['Communication', qc.communication.label, qc.communication.note],
                [
                  'Repetition',
                  qc.unnecessaryRepetition.detected ? 'Needs Improvement' : 'Strong',
                  qc.unnecessaryRepetition.note,
                ],
              ];
              return (
                <div className="rounded-xl border border-purple-500/30 bg-purple-950/20 p-2.5 space-y-2">
                  <div className="flex items-center justify-between text-[10px] font-bold uppercase text-purple-300">
                    <span>🎯 Live Answer Quality Coach</span>
                    <span className="font-mono text-emerald-300">7 Dimensions</span>
                  </div>
                  <div className="grid grid-cols-1 gap-1 text-[10px]">
                    {rows.map(([name, label, note]) => (
                      <div
                        key={name}
                        className="rounded bg-black/40 px-2 py-1 flex items-center justify-between gap-2"
                        title={note}
                      >
                        <span className="text-slate-300">{name}</span>
                        <span
                          className={`font-mono font-bold ${
                            label === 'Strong'
                              ? 'text-emerald-300'
                              : label === 'Good'
                              ? 'text-sky-300'
                              : label === 'Issue Detected'
                              ? 'text-red-300'
                              : 'text-amber-300'
                          }`}
                        >
                          {label}
                        </span>
                      </div>
                    ))}
                  </div>
                  <div className="text-[10px] text-sky-200">
                    Coach Tip: {qc.suggestedImprovement}
                  </div>
                  {qc.missingEvidence.length > 0 && (
                    <div className="text-[10px] text-amber-200">
                      Missing Evidence: {qc.missingEvidence.join('; ')}
                    </div>
                  )}
                  {qc.incorrectStatements.length > 0 && (
                    <div className="text-[10px] text-red-300">
                      Incorrect Statements: {qc.incorrectStatements.join('; ')}
                    </div>
                  )}
                </div>
              );
            })()}
            <div>
              <div className="text-[10px] font-bold uppercase text-emerald-400">Strengths</div>
              <ul className="mt-1 space-y-1 text-xs text-slate-300">
                {debriefModal.strengths.map((s, i) => <li key={i}>• {s}</li>)}
              </ul>
            </div>
            <div>
              <div className="text-[10px] font-bold uppercase text-amber-400">To Sharpen</div>
              <ul className="mt-1 space-y-1 text-xs text-slate-300">
                {debriefModal.improvements.map((s, i) => <li key={i}>• {s}</li>)}
              </ul>
            </div>
            <div>
              <div className="text-[10px] font-bold uppercase text-purple-400">Likely Next Follow-Ups</div>
              <ul className="mt-1 space-y-1 text-xs text-slate-300">
                {debriefModal.nextFollowUps.map((s, i) => <li key={i}>• {s}</li>)}
              </ul>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
