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

  sendAudioChunk: (chunk: ArrayBuffer) =>
    ipcRenderer.invoke(IPC_CHANNELS.AUDIO_CHUNK, chunk),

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

  // --- Ollama ---
  generateResponse: (prompt: string, context?: string, chatHistory?: any[]) =>
    ipcRenderer.invoke(IPC_CHANNELS.OLLAMA_GENERATE, prompt, context, chatHistory),

  checkOllamaHealth: () =>
    ipcRenderer.invoke(IPC_CHANNELS.OLLAMA_HEALTH),

  onOllamaStart: (callback: (data: any) => void) => {
    const handler = (_event: any, data: any) => callback(data);
    ipcRenderer.on('ollama:start', handler);
    return () => { ipcRenderer.removeListener('ollama:start', handler); };
  },
  onOllamaStream: createListener<string>(IPC_CHANNELS.OLLAMA_STREAM),
  onOllamaDone: (callback: (data: string) => void) => {
    const handler = (_event: any, data: string) => callback(data);
    ipcRenderer.on('ollama:done', handler);
    return () => { ipcRenderer.removeListener('ollama:done', handler); };
  },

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
