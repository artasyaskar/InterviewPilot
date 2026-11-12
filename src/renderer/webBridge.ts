/**
 * InterviewPilot — Universal Web & Mobile Companion Bridge
 *
 * Polyfills `window.electronAPI` when running inside Android Chrome / Safari / external browser,
 * maintaining persistent WebSocket sync (`/ws/session`), token auth if on LAN PIN mode,
 * live screen context updates, and full REST parity with MobileServer.
 */

import type {
  AnswerLengthMode,
  CaptureStatus,
  ClaimVerificationResult,
  CodingSolution,
  CompanionChatMessage,
  CompanionSessionInfo,
  ConversationMemorySnapshot,
  ElectronAPI,
  IncrementalTranscriptEvent,
  LiveQualityEvaluation,
  MobileServerStatus,
  OllamaHealthStatus,
  Profile,
  ScreenContextEnvelope,
  Session,
  Settings,
} from '../shared/types';

export function setupWebBridge(): void {
  if (typeof window === 'undefined' || window.electronAPI) {
    return;
  }

  const origin = window.location.origin;
  const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';

  const getToken = () => window.localStorage.getItem('ip_session_token') || '';
  const authHeaders = (): Record<string, string> => {
    const t = getToken();
    return t ? { Authorization: `Bearer ${t}` } : {};
  };
  let bootstrapPromise: Promise<string> | null = null;

  async function ensureAuthToken(forceRefresh = false): Promise<string> {
    const existing = getToken();
    if (existing && !forceRefresh) return existing;

    const isLocalhost =
      window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
    if (!isLocalhost) return existing;

    if (!bootstrapPromise) {
      bootstrapPromise = (async () => {
        try {
          const res = await fetch(`${origin}/api/pair`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: 'usb_bootstrap' }),
          });
          if (res.ok) {
            const data = await res.json();
            if (data?.success && data?.token) {
              window.localStorage.setItem('ip_session_token', data.token);
              return data.token as string;
            }
          }
        } catch {
          // ignore network error
        } finally {
          bootstrapPromise = null;
        }
        return '';
      })();
    }
    return bootstrapPromise;
  }

  const listeners: Record<string, Set<(data: any) => void>> = {
    audio_level: new Set(),
    vad_state: new Set(),
    transcript_update: new Set(),
    transcription_error: new Set(),
    coach_start: new Set(),
    coach_stream: new Set(),
    coach_done: new Set(),
    coding_stream: new Set(),
    coding_done: new Set(),
    screen_context_update: new Set(),
    session_info: new Set(),
    claim_check_result: new Set(),
    turn_state_update: new Set(),
    transcript_state_update: new Set(),
    quality_coach_update: new Set(),
    chat_history_sync: new Set(),
    chat_reset: new Set(),
    status_update: new Set(),
    ws_connection: new Set(),
  };

  let socket: WebSocket | null = null;
  let reconnectAttempts = 0;
  let connectInFlight = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let lastServerActivityAt = Date.now();
  let consecutiveFailures = 0;
  const RECONNECT_BACKOFF_MS = [200, 400, 800, 1200, 1800];

  function notifyWsState(connected: boolean) {
    listeners.ws_connection.forEach((fn) => fn(connected));
  }

  function scheduleReconnect(delayOverrideMs?: number) {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const delay =
      typeof delayOverrideMs === 'number'
        ? delayOverrideMs
        : RECONNECT_BACKOFF_MS[Math.min(reconnectAttempts, RECONNECT_BACKOFF_MS.length - 1)];
    reconnectAttempts++;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectWebSocket();
    }, delay);
  }

  async function reconnectNow(forceTokenRefresh = false) {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    reconnectAttempts = 0;
    if (forceTokenRefresh) {
      const isLocalhost =
        window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
      if (isLocalhost) {
        window.localStorage.removeItem('ip_session_token');
        await ensureAuthToken(true);
      }
    }
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      const prev = socket;
      socket = null;
      try {
        prev.onclose = null;
        prev.onerror = null;
        prev.close();
      } catch {
        // ignore
      }
    }
    await connectWebSocket();
  }

  async function connectWebSocket() {
    if (connectInFlight) return;
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      return;
    }
    connectInFlight = true;
    try {
      const tok = await ensureAuthToken();
      const wsUrl = `${wsProtocol}//${window.location.host}/ws/session${
        tok ? `?token=${encodeURIComponent(tok)}` : ''
      }`;
      const ws = new WebSocket(wsUrl);
      socket = ws;

      ws.onopen = () => {
        if (socket !== ws) return;
        reconnectAttempts = 0;
        consecutiveFailures = 0;
        lastServerActivityAt = Date.now();
        notifyWsState(true);
      };

      ws.onmessage = (event) => {
        if (socket !== ws) return;
        lastServerActivityAt = Date.now();
        consecutiveFailures = 0;
        try {
          const msg = JSON.parse(event.data);
          listeners[msg.type]?.forEach((fn) => fn(msg.payload));
        } catch (e) {
          console.error('[WebBridge] WS message parse error:', e);
        }
      };

      ws.onclose = (ev) => {
        if (socket !== ws) return;
        socket = null;
        notifyWsState(false);
        consecutiveFailures++;
        const isLocalhost =
          window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
        if (ev.code === 4001 || ev.code === 1008 || (isLocalhost && consecutiveFailures >= 1)) {
          window.localStorage.removeItem('ip_session_token');
        }
        scheduleReconnect();
      };

      ws.onerror = () => {
        if (socket !== ws) return;
        notifyWsState(false);
      };
    } catch (e) {
      notifyWsState(false);
      console.error('[WebBridge] WS connection failure:', e);
      scheduleReconnect();
    } finally {
      connectInFlight = false;
    }
  }

  void connectWebSocket();

  // 4-second ping/pong liveness watchdog to detect silent ADB/sleep dead sockets immediately
  setInterval(() => {
    if (!socket) {
      if (!reconnectTimer && !connectInFlight) {
        void connectWebSocket();
      }
      return;
    }
    if (socket.readyState === WebSocket.OPEN) {
      if (Date.now() - lastServerActivityAt > 9500) {
        void reconnectNow(false);
      } else {
        try {
          socket.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
        } catch {
          void reconnectNow(false);
        }
      }
    }
  }, 4000);

  // Instant wake/network recovery listeners
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        if (!socket || socket.readyState !== WebSocket.OPEN || Date.now() - lastServerActivityAt > 6000) {
          void reconnectNow(false);
        }
      }
    });
  }
  window.addEventListener('online', () => {
    void reconnectNow(false);
  });
  window.addEventListener('focus', () => {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      void reconnectNow(false);
    }
  });

  function addListener<T>(type: string, callback: (data: T) => void): () => void {
    if (!listeners[type]) listeners[type] = new Set();
    listeners[type].add(callback);
    return () => {
      listeners[type]?.delete(callback);
    };
  }

  async function apiFetch(pathUrl: string, init: RequestInit = {}): Promise<Response> {
    await ensureAuthToken();
    const doFetch = () =>
      fetch(`${origin}${pathUrl}`, {
        ...init,
        headers: {
          ...authHeaders(),
          ...(init.headers || {}),
        },
      });
    let res = await doFetch();
    if (res.status === 401) {
      const isLocalhost =
        window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
      if (isLocalhost) {
        window.localStorage.removeItem('ip_session_token');
        const newTok = await ensureAuthToken(true);
        if (newTok) {
          res = await doFetch();
          void reconnectNow(false);
        }
      }
    }
    return res;
  }

  // Expose helper events for MobileCompanionPage connection indicator
  (window as any).__ipBridge = {
    getToken: () => getToken(),
    reconnectNow: () => reconnectNow(true),
    onWsState: (cb: (connected: boolean) => void) => addListener('ws_connection', cb),
    onSessionInfo: (cb: (info: CompanionSessionInfo) => void) => addListener('session_info', cb),
    onCoachStreamWithMeta: (
      cb: (packet: { chunk: string; generationId?: string }) => void
    ) =>
      addListener('coach_stream', (d: any) => {
        if (typeof d === 'string') {
          cb({ chunk: d });
        } else {
          cb({ chunk: String(d?.chunk ?? ''), generationId: d?.generationId });
        }
      }),
    pairWithPin: async (pin: string) => {
      const res = await fetch(`${origin}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin }),
      });
      const data = await res.json();
      if (data.success && data.token) {
        window.localStorage.setItem('ip_session_token', data.token);
        socket?.close();
      }
      return data;
    },
  };

  const webElectronAPI: ElectronAPI = {
    startAudio: async (deviceId?: string) => {
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'start_audio', deviceId }));
      }
      return { success: true };
    },
    stopAudio: async () => {
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'stop_audio' }));
      }
      return { success: true };
    },
    sendAudioChunk: async (
      chunk: ArrayBuffer,
      meta?: { seq?: number; startMs?: number; endMs?: number; rmsPeak?: number }
    ) => {
      try {
        const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
        if (typeof meta?.seq === 'number') headers['X-Audio-Seq'] = String(meta.seq);
        if (typeof meta?.startMs === 'number') headers['X-Audio-Start-Ms'] = String(meta.startMs);
        if (typeof meta?.endMs === 'number') headers['X-Audio-End-Ms'] = String(meta.endMs);
        if (typeof meta?.rmsPeak === 'number') headers['X-Audio-Rms-Peak'] = String(meta.rmsPeak);
        const res = await apiFetch('/api/audio-chunk', {
          method: 'POST',
          headers,
          body: chunk,
        });
        return res.ok ? await res.json() : null;
      } catch {
        return null;
      }
    },
    onAudioLevel: (cb) => addListener('audio_level', cb),
    onVadState: (cb: any) => addListener('vad_state', cb),

    onTranscriptionUpdate: (cb) => addListener('transcript_update', cb),
    onTranscriptionError: (cb) => addListener('transcription_error', cb),

    generateResponse: async (prompt, context, chatHistory, options) => {
      const res = await apiFetch('/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt, context, chatHistory, options }),
      });
      if (!res.ok) throw new Error(`Generation failed: ${res.statusText}`);
      return await res.json();
    },

    checkOllamaHealth: async (): Promise<OllamaHealthStatus> => {
      try {
        const res = await apiFetch('/api/health');
        return res.ok ? await res.json() : { status: 'disconnected' };
      } catch {
        return { status: 'disconnected' };
      }
    },

    onOllamaStart: (cb: any) => addListener('coach_start', cb),
    onOllamaStream: (cb) =>
      addListener('coach_stream', (d: any) =>
        cb(typeof d === 'string' ? d : String(d?.chunk ?? ''))
      ),
    onOllamaDone: (cb: any) => addListener('coach_done', cb),
    onClaimCheckResult: (cb: (r: ClaimVerificationResult) => void) =>
      addListener('claim_check_result', cb),

    getTurnState: async () => {
      const res = await apiFetch('/api/turn/state');
      return res.ok ? await res.json() : null;
    },
    onTurnStateUpdate: (cb: any) => addListener('turn_state_update', cb),
    setTurnPin: async (pinned: boolean) => {
      const res = await apiFetch('/api/turn/pin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pinned }),
      });
      return await res.json();
    },
    setInterviewMode: async (mode: any) => {
      const res = await apiFetch('/api/turn/mode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      return await res.json();
    },
    setAnswerLengthMode: async (mode: AnswerLengthMode) => {
      const res = await apiFetch('/api/turn/length', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      return await res.json();
    },
    getConversationMemory: async (): Promise<ConversationMemorySnapshot | null> => {
      const res = await apiFetch('/api/memory');
      if (res.ok) return await res.json();
      return {
        activeTopic: '',
        activeProject: '',
        previousQuestions: [],
        candidateAnswersCount: 0,
        technicalDecisions: [],
        explainedConcepts: [],
        unresolvedFollowUps: [],
        activeScreenSequence: 0,
        currentGenerationId: '',
      };
    },
    getLatestQuality: async (): Promise<LiveQualityEvaluation | null> => {
      const res = await apiFetch('/api/quality');
      return res.ok ? await res.json() : null;
    },
    onTranscriptStateUpdate: (cb: (ev: IncrementalTranscriptEvent) => void) =>
      addListener('transcript_state_update', cb),
    onQualityCoachUpdate: (cb: (q: LiveQualityEvaluation) => void) =>
      addListener('quality_coach_update', cb),
    getChatHistory: async (): Promise<CompanionChatMessage[]> => {
      const res = await apiFetch('/api/chat/history');
      if (!res.ok) return [];
      const data = await res.json();
      return Array.isArray(data?.messages) ? data.messages : [];
    },
    resetChat: async () => {
      const res = await apiFetch('/api/chat/reset', { method: 'POST' });
      return await res.json();
    },
    onChatHistorySync: (cb: (msgs: CompanionChatMessage[]) => void) =>
      addListener('chat_history_sync', cb),
    onChatReset: (cb: () => void) => addListener('chat_reset', cb),
    pivotLastAnswer: async (action: any) => {
      const res = await apiFetch('/api/turn/pivot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      return await res.json();
    },
    generateSessionSummary: async () => {
      const res = await apiFetch('/api/session/summary', {
        method: 'POST',
      });
      return await res.json();
    },

    solveCodingScreen: async (language = 'python', customPrompt?: string): Promise<CodingSolution> => {
      const res = await apiFetch('/api/snap', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language, customPrompt }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || 'Failed to solve screen');
      }
      const data = await res.json();
      return data.solution;
    },

    onCodingStream: (cb) => addListener('coding_stream', cb),
    onCodingResponse: (cb) => addListener('coding_done', cb),

    getScreenContext: async (): Promise<ScreenContextEnvelope | null> => {
      const res = await apiFetch('/api/screen-context');
      if (!res.ok) return null;
      const data = await res.json();
      return data.envelope || null;
    },

    refreshScreenContext: async (forceOcr = true): Promise<ScreenContextEnvelope> => {
      const res = await apiFetch('/api/capture/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ forceOcr }),
      });
      const data = await res.json();
      return data.envelope;
    },

    onScreenContextUpdate: (cb) => addListener('screen_context_update', cb),

    getSessionInfo: async (): Promise<CompanionSessionInfo> => {
      const res = await apiFetch('/api/session');
      return await res.json();
    },

    revokeMobileSessions: async (all = true) => {
      const res = await apiFetch('/api/session/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ all }),
      });
      return await res.json();
    },

    rotatePairingPin: async () => {
      const res = await apiFetch('/api/session/rotate-pin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revokeExisting: true }),
      });
      return await res.json();
    },

    startAudioLoopback: async (deviceIndex?: number) => {
      const res = await apiFetch('/api/audio/loopback/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceIndex }),
      });
      return await res.json();
    },

    stopAudioLoopback: async () => {
      const res = await apiFetch('/api/audio/loopback/stop', {
        method: 'POST',
      });
      return await res.json();
    },

    getAudioLoopbackStatus: async () => {
      const res = await apiFetch('/api/audio/status');
      return await res.json();
    },

    getMobileStatus: async (): Promise<MobileServerStatus> => {
      try {
        const res = await apiFetch('/api/status');
        return await res.json();
      } catch {
        return {
          isRunning: false,
          port: 3000,
          localIp: window.location.hostname,
          localUrls: [origin],
          connectedClients: 0,
        };
      }
    },

    startMobileServer: async () => {
      const res = await apiFetch('/api/status');
      return await res.json();
    },

    getProfile: async (): Promise<Profile> => {
      const res = await apiFetch('/api/profile');
      return await res.json();
    },

    saveProfile: async (profile: Profile) => {
      const res = await apiFetch('/api/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(profile),
      });
      return await res.json();
    },

    parsePdf: async () => null,
    parseLinkedinPdf: async () => null,
    syncGithub: async (username: string) => {
      const res = await apiFetch('/api/github-sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username }),
      });
      return await res.json();
    },

    getSettings: async (): Promise<Settings> => {
      const res = await apiFetch('/api/settings');
      return await res.json();
    },

    updateSettings: async (settings: Partial<Settings>) => {
      const res = await apiFetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      });
      return await res.json();
    },

    getCaptureStatus: async (): Promise<CaptureStatus> => {
      const res = await apiFetch('/api/capture-status');
      return await res.json();
    },

    setContentProtection: async () => ({ success: true }),

    listSessions: async (): Promise<Session[]> => {
      try {
        const res = await apiFetch('/api/sessions');
        return await res.json();
      } catch {
        return [];
      }
    },

    saveSession: async (session: Session) => {
      const res = await apiFetch('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(session),
      });
      return await res.json();
    },

    deleteSession: async (id: string) => {
      const res = await apiFetch(`/api/sessions/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      return await res.json();
    },
  };

  window.electronAPI = webElectronAPI;
}
