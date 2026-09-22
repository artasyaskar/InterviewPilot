// ============================================================
// InterviewPilot — Shared Type Definitions
// ============================================================
// Types shared between Main Process and Renderer Process.
// Imported by both via relative paths; compiled into both targets.

// ============================================================
// Data Models
// ============================================================

/** User profile for personalized interview coaching */
export interface Profile {
  name: string;
  headline?: string;
  about?: string;
  githubUsername?: string;
  education: string;
  skills: string[];
  skillsMatrix?: SkillMatrixEntry[];
  projects: ProjectEntry[];
  experience: ExperienceEntry[];
  achievements: string[];
  starStories?: StarStory[];
  careerGoals?: CareerGoals;
  certifications?: CertificationEntry[];
  fullResumeText?: string;
  linkedinText?: string;
  targetJob?: TargetJob;
}

export interface TargetJob {
  title: string;
  company: string;
  description: string;
  requirements: string;
}

export interface SkillMatrixEntry {
  skillName: string;
  confidence: number; // 1 to 10
}

export interface StarStory {
  id: string;
  situation: string;
  task: string;
  action: string;
  result: string;
  reflection: string;
  tags: string[];
}

export interface CareerGoals {
  shortTerm: string;
  longTerm: string;
  targetRoles: string[];
  preferredTech: string[];
}

export interface CertificationEntry {
  name: string;
  issuer: string;
  date: string;
}

export interface ProjectEntry {
  name: string;
  description: string;
  problemSolved?: string;
  architecture?: string;
  technologies: string[];
  challenges?: string;
  solutions?: string;
  lessonsLearned?: string;
  futureImprovements?: string;
  repoLink?: string;
  demoLink?: string;
  githubSource?: boolean;
  highlights?: string[];
}

export interface ExperienceEntry {
  title: string;
  company: string;
  duration: string;
  description: string;
  highlights: string[];
}

/** Application settings persisted to data/settings.json */
export interface Settings {
  ollamaUrl: string;
  modelName: string;
  microphoneId: string;
  theme: 'dark' | 'light';
  contentProtection: boolean;
  autoStart: boolean;
  pythonPath: string;
  whisperModel: string;
  answerMode?: 'short' | 'medium' | 'detailed';
  aiProvider?: 'ollama' | 'groq';
  groqApiKey?: string;
  groqModel?: string;
}

// ============================================================
// Speech-to-Text
// ============================================================

/** Result of a Whisper transcription run */
export interface TranscriptionResult {
  text: string;
  segments: TranscriptionSegment[];
  language: string;
}

export interface TranscriptionSegment {
  text: string;
  start: number;
  end: number;
  confidence: number;
}

// ============================================================
// Ollama
// ============================================================

export interface GenerationMetrics {
  promptSize: number;
  retrievedChunksCount: number;
  retrievalTimeMs: number;
  generationTimeMs: number;
  totalTimeMs: number;
  cacheHit: boolean;
}

/** Response from the Ollama /api/generate endpoint */
export interface OllamaResponse {
  model: string;
  created_at?: string;
  response: string;
  done: boolean;
  context?: number[];
  total_duration?: number;
  load_duration?: number;
  eval_count?: number;
  eval_duration?: number;
  metrics?: GenerationMetrics;
}

/** Health check result for the Ollama server */
export interface OllamaHealthStatus {
  status: 'connected' | 'disconnected' | 'error';
  models?: string[];
  error?: string;
}

// ============================================================
// Screen Capture Research
// ============================================================

export interface CaptureStatus {
  contentProtection: boolean;
  displayCount: number;
  displays: DisplayInfo[];
  windowCount: number;
  sources: CaptureSource[];
}

export interface DisplayInfo {
  id: number;
  label: string;
  bounds: { x: number; y: number; width: number; height: number };
  scaleFactor: number;
  rotation: number;
  internal: boolean;
}

export interface CaptureSource {
  id: string;
  name: string;
  thumbnailDataUrl: string;
  displayId: string;
  appIconDataUrl?: string;
}

// ============================================================
// Sessions
// ============================================================

/** A recorded interview practice session */
export interface Session {
  id: string;
  startTime: string;
  endTime?: string;
  transcript: TranscriptEntry[];
  suggestions: string[];
  duration?: number;
}

/** A single entry in the live transcript */
export interface TranscriptEntry {
  id: string;
  type: 'question' | 'answer' | 'system';
  text: string;
  timestamp: string;
  confidence?: number;
}

// ============================================================
// Live Coding & Screen Solver Models
// ============================================================

export interface CodingSolution {
  id: string;
  timestamp: string;
  problemTitle: string;
  problemDescription: string;
  spokenPitch: string;
  language: string;
  code: string;
  timeComplexity: string;
  spaceComplexity: string;
  testCases?: Array<{ input: string; expectedOutput: string; explanation?: string }>;
  explanation?: string[];
  dryRun?: string;
  status?: 'analyzing' | 'generating' | 'completed' | 'error';
  error?: string;
}

// ============================================================
// Mobile Companion Server Models
// ============================================================

export interface MobileServerStatus {
  isRunning: boolean;
  port: number;
  localIp: string;
  localUrls: string[];
  connectedClients: number;
  qrCodeDataUrl?: string;
}

export interface MobileClientMessage {
  type: 'snap_solve' | 'ask_question' | 'set_language' | 'toggle_audio' | 'start_audio' | 'stop_audio' | 'ping';
  payload?: any;
}

export interface MobileServerMessage {
  type: 'transcript_update' | 'coach_start' | 'coach_stream' | 'coach_done' | 'coding_stream' | 'coding_done' | 'coding_status' | 'status_update' | 'error' | 'audio_level' | 'vad_state';
  payload: any;
}

// ============================================================
// IPC Channel Constants
// ============================================================

export const IPC_CHANNELS = {
  // Audio
  AUDIO_START: 'audio:start',
  AUDIO_STOP: 'audio:stop',
  AUDIO_CHUNK: 'audio:chunk',
  AUDIO_LEVEL: 'audio:level',

  // Transcription
  TRANSCRIPTION_UPDATE: 'transcription:update',
  TRANSCRIPTION_ERROR: 'transcription:error',

  // Ollama
  OLLAMA_GENERATE: 'ollama:generate',
  OLLAMA_RESPONSE: 'ollama:response',
  OLLAMA_HEALTH: 'ollama:health',
  OLLAMA_STREAM: 'ollama:stream',

  // Coding & Screen Analysis
  CODING_SOLVE_SCREEN: 'coding:solveScreen',
  CODING_STREAM: 'coding:stream',
  CODING_RESPONSE: 'coding:response',

  // Mobile Companion Server
  MOBILE_GET_STATUS: 'mobile:getStatus',
  MOBILE_START_SERVER: 'mobile:startServer',

  // Profile
  PROFILE_GET: 'profile:get',
  PROFILE_SAVE: 'profile:save',
  PROFILE_PARSE_PDF: 'profile:parsePdf',
  PROFILE_PARSE_LINKEDIN_PDF: 'profile:parseLinkedinPdf',
  GITHUB_SYNC: 'github:sync',

  // Settings
  SETTINGS_GET: 'settings:get',
  SETTINGS_UPDATE: 'settings:update',

  // Capture Research
  CAPTURE_GET_STATUS: 'capture:getStatus',
  CAPTURE_SET_PROTECTION: 'capture:setProtection',

  // Sessions
  SESSIONS_LIST: 'sessions:list',
  SESSIONS_SAVE: 'sessions:save',
  SESSIONS_DELETE: 'sessions:delete',
} as const;

// ============================================================
// Preload Bridge — Electron API Interface
// ============================================================

/** Typed API exposed to the renderer via contextBridge */
export interface ElectronAPI {
  // Audio
  startAudio: (deviceId?: string) => Promise<{ success: boolean; error?: string }>;
  stopAudio: () => Promise<{ success: boolean }>;
  sendAudioChunk: (chunk: ArrayBuffer) => Promise<TranscriptionResult | null>;
  sendAudioLevel?: (level: number) => void;
  sendVadState?: (state: string) => void;
  onRemoteStartAudio?: (callback: (deviceId?: string) => void) => () => void;
  onRemoteStopAudio?: (callback: () => void) => () => void;
  onRemoteToggleAudio?: (callback: () => void) => () => void;
  onVadState?: (callback: (data: { state: string }) => void) => () => void;
  onAudioLevel: (callback: (level: number) => void) => () => void;

  // Transcription
  onTranscriptionUpdate: (callback: (result: TranscriptionResult) => void) => () => void;
  onTranscriptionError: (callback: (error: string) => void) => () => void;

  // Ollama
  generateResponse: (prompt: string, context?: string, chatHistory?: any[]) => Promise<OllamaResponse>;
  checkOllamaHealth: () => Promise<OllamaHealthStatus>;
  onOllamaStart?: (callback: (data: any) => void) => () => void;
  onOllamaStream: (callback: (chunk: string) => void) => () => void;
  onOllamaDone?: (callback: (response: string) => void) => () => void;

  // Live Coding & Screen Analysis
  solveCodingScreen: (language?: string, customPrompt?: string) => Promise<CodingSolution>;
  onCodingStream: (callback: (chunk: string) => void) => () => void;
  onCodingResponse: (callback: (solution: CodingSolution) => void) => () => void;

  // Mobile Companion Server
  getMobileStatus: () => Promise<MobileServerStatus>;
  startMobileServer: (port?: number) => Promise<MobileServerStatus>;

  // Profile
  getProfile: () => Promise<Profile>;
  saveProfile: (profile: Profile) => Promise<{ success: boolean; error?: string }>;
  parsePdf: () => Promise<Profile | null>;
  parseLinkedinPdf: () => Promise<Profile | null>;
  syncGithub: (username: string) => Promise<{ success: boolean; error?: string }>;

  // Settings
  getSettings: () => Promise<Settings>;
  updateSettings: (settings: Partial<Settings>) => Promise<{ success: boolean }>;

  // Capture Research
  getCaptureStatus: () => Promise<CaptureStatus>;
  setContentProtection: (enabled: boolean) => Promise<{ success: boolean }>;

  // Sessions
  listSessions: () => Promise<Session[]>;
  saveSession: (session: Session) => Promise<{ success: boolean }>;
  deleteSession: (id: string) => Promise<{ success: boolean }>;
}

// Extend the global Window interface so the renderer can access electronAPI
declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}
