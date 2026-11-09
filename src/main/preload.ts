/**
 * InterviewPilot — Preload Script
 *
 * Securely bridges the Electron main process and the renderer process
 * using contextBridge. Only whitelisted IPC channels are exposed.
 *
 * Security model:
 * - contextIsolation: true  (renderer cannot access Node.js globals)
 * - nodeIntegration: false  (no require() in renderer)
 * - All communication flows through typed invoke/on handlers
 */

import { contextBridge, ipcRenderer } from 'electron';
import { IPC_CHANNELS } from '../shared/types';
import type {
  ElectronAPI,
  Profile,
  Session,
  TranscriptionResult,
} from '../shared/types';

// ============================================================
// Listener Factory
// ============================================================

/**
 * Creates a typed event listener that returns an unsubscribe function.
 * Prevents memory leaks by allowing the renderer to clean up listeners.
 */
function createListener<T>(channel: string) {
  return (callback: (data: T) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, data: T) => callback(data);
    ipcRenderer.on(channel, handler);
    return () => {
      ipcRenderer.removeListener(channel, handler);
    };
  };
}

// ============================================================
// API Definition
// ============================================================

const electronAPI: ElectronAPI = {
  // --- Audio ---
  startAudio: (deviceId?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.AUDIO_START, deviceId),

  stopAudio: () =>
    ipcRenderer.invoke(IPC_CHANNELS.AUDIO_STOP),

  sendAudioChunk: (chunk: ArrayBuffer, meta?: import('../shared/types').AudioChunkMeta) =>
    ipcRenderer.invoke(IPC_CHANNELS.AUDIO_CHUNK, chunk, meta),

  sendAudioLevel: (level: number) => ipcRenderer.send(IPC_CHANNELS.AUDIO_LEVEL, level),
  sendVadState: (state: string) => ipcRenderer.send('audio:vad_state', state),
  onRemoteStartAudio: (callback: (deviceId?: string) => void) => {
    const handler = (_event: any, devId?: string) => callback(devId);
    ipcRenderer.on('remote:audio:start', handler);
    return () => { ipcRenderer.removeListener('remote:audio:start', handler); };
  },
  onRemoteStopAudio: (callback: () => void) => {
    const handler = () => callback();
    ipcRenderer.on('remote:audio:stop', handler);
    return () => { ipcRenderer.removeListener('remote:audio:stop', handler); };
  },
  onRemoteToggleAudio: (callback: () => void) => {
    const handler = () => callback();
    ipcRenderer.on('remote:audio:toggle', handler);
    return () => { ipcRenderer.removeListener('remote:audio:toggle', handler); };
  },

  onAudioLevel: createListener<number>(IPC_CHANNELS.AUDIO_LEVEL),

  // --- Transcription ---
  onTranscriptionUpdate: createListener<TranscriptionResult>(
    IPC_CHANNELS.TRANSCRIPTION_UPDATE
  ),

  onTranscriptionError: createListener<string>(
    IPC_CHANNELS.TRANSCRIPTION_ERROR
  ),

  // --- Ollama / Groq Coach ---
  generateResponse: (
    prompt: string,
    context?: string,
    chatHistory?: any[],
    options?: { includeScreen?: boolean; forceFreshScreen?: boolean }
  ) => ipcRenderer.invoke(IPC_CHANNELS.OLLAMA_GENERATE, prompt, context, chatHistory, options),

  checkOllamaHealth: () =>
    ipcRenderer.invoke(IPC_CHANNELS.OLLAMA_HEALTH),

  onOllamaStart: (callback: (data: any) => void) => {
    const handler = (_event: any, data: any) => callback(data);
    ipcRenderer.on('ollama:start', handler);
    return () => { ipcRenderer.removeListener('ollama:start', handler); };
  },
  onOllamaStream: createListener<string>(IPC_CHANNELS.OLLAMA_STREAM),
  onOllamaDone: (callback: (data: any) => void) => {
    const handler = (_event: any, data: any) => callback(data);
    ipcRenderer.on('ollama:done', handler);
    return () => { ipcRenderer.removeListener('ollama:done', handler); };
  },
  onClaimCheckResult: createListener<any>(IPC_CHANNELS.CLAIM_CHECK_RESULT),

  // --- Conversational Turn & Barge-In Controls ---
  getTurnState: () => ipcRenderer.invoke(IPC_CHANNELS.TURN_GET_STATE),
  onTurnStateUpdate: createListener<any>(IPC_CHANNELS.TURN_STATE_UPDATE),
  setTurnPin: (pinned: boolean) => ipcRenderer.invoke(IPC_CHANNELS.TURN_SET_PIN, pinned),
  setInterviewMode: (mode: any) => ipcRenderer.invoke(IPC_CHANNELS.TURN_SET_MODE, mode),
  setAnswerLengthMode: (mode: any) => ipcRenderer.invoke(IPC_CHANNELS.TURN_SET_LENGTH_MODE, mode),
  pivotLastAnswer: (action: any) => ipcRenderer.invoke(IPC_CHANNELS.TURN_PIVOT_ANSWER, action),
  generateSessionSummary: () => ipcRenderer.invoke(IPC_CHANNELS.SESSION_GENERATE_SUMMARY),
  getConversationMemory: () => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_GET_SNAPSHOT),
  getLatestQuality: () => ipcRenderer.invoke(IPC_CHANNELS.QUALITY_GET_LATEST),
  onTranscriptStateUpdate: createListener<any>('transcript:stateUpdate'),
  onQualityCoachUpdate: createListener<any>('quality:update'),
  getChatHistory: () => ipcRenderer.invoke(IPC_CHANNELS.CHAT_GET_HISTORY),
  resetChat: () => ipcRenderer.invoke(IPC_CHANNELS.CHAT_RESET),
  onChatHistorySync: createListener<any[]>('chat:historySync'),
  onChatReset: createListener<void>('chat:reset'),

  // --- Profile ---
  getProfile: () =>
    ipcRenderer.invoke(IPC_CHANNELS.PROFILE_GET),

  saveProfile: (profile: Profile) =>
    ipcRenderer.invoke(IPC_CHANNELS.PROFILE_SAVE, profile),

  parsePdf: () =>
    ipcRenderer.invoke(IPC_CHANNELS.PROFILE_PARSE_PDF),

  parseLinkedinPdf: () =>
    ipcRenderer.invoke(IPC_CHANNELS.PROFILE_PARSE_LINKEDIN_PDF),

  syncGithub: (username: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.GITHUB_SYNC, username),

  // --- Settings ---
  getSettings: () =>
    ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_GET),

  updateSettings: (settings) =>
    ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_UPDATE, settings),

  // --- Capture Research ---
  getCaptureStatus: () =>
    ipcRenderer.invoke(IPC_CHANNELS.CAPTURE_GET_STATUS),

  setContentProtection: (enabled: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.CAPTURE_SET_PROTECTION, enabled),

  // --- Live Coding & Screen Analysis ---
  solveCodingScreen: (language?: string, customPrompt?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.CODING_SOLVE_SCREEN, language, customPrompt),

  onCodingStream: createListener<string>(IPC_CHANNELS.CODING_STREAM),
  onCodingResponse: createListener<any>(IPC_CHANNELS.CODING_RESPONSE),

  // --- Live Screen Context & Session ---
  getScreenContext: () =>
    ipcRenderer.invoke(IPC_CHANNELS.SCREEN_GET_CONTEXT),
  refreshScreenContext: (forceOcr = true) =>
    ipcRenderer.invoke(IPC_CHANNELS.SCREEN_REFRESH_CONTEXT, forceOcr),
  onScreenContextUpdate: createListener<any>(IPC_CHANNELS.SCREEN_CONTEXT_UPDATED),
  getSessionInfo: () =>
    ipcRenderer.invoke(IPC_CHANNELS.SESSION_GET_INFO),
  openOnAndroidPhone: (url?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.ADB_OPEN_COMPANION, url),
  revokeMobileSessions: (all = true) =>
    ipcRenderer.invoke(IPC_CHANNELS.SESSION_REVOKE_TOKENS, all),
  rotatePairingPin: () =>
    ipcRenderer.invoke(IPC_CHANNELS.SESSION_ROTATE_PIN),
  startAudioLoopback: (deviceIndex?: number) =>
    ipcRenderer.invoke(IPC_CHANNELS.AUDIO_LOOPBACK_START, deviceIndex),
  stopAudioLoopback: () =>
    ipcRenderer.invoke(IPC_CHANNELS.AUDIO_LOOPBACK_STOP),
  getAudioLoopbackStatus: () =>
    ipcRenderer.invoke(IPC_CHANNELS.AUDIO_LOOPBACK_STATUS),

  // --- Mobile Companion Server ---
  getMobileStatus: () =>
    ipcRenderer.invoke(IPC_CHANNELS.MOBILE_GET_STATUS),

  startMobileServer: (port?: number) =>
    ipcRenderer.invoke(IPC_CHANNELS.MOBILE_START_SERVER, port),

  // --- Sessions ---
  listSessions: () =>
    ipcRenderer.invoke(IPC_CHANNELS.SESSIONS_LIST),

  saveSession: (session: Session) =>
    ipcRenderer.invoke(IPC_CHANNELS.SESSIONS_SAVE, session),

  deleteSession: (id: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.SESSIONS_DELETE, id),
};

// ============================================================
// Expose to Renderer
// ============================================================

contextBridge.exposeInMainWorld('electronAPI', electronAPI);

console.log('[Preload] electronAPI exposed to renderer');
