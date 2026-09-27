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
  lanModeEnabled?: boolean;
  mobilePort?: number;
  geminiApiKey?: string;
  loopbackDeviceIndex?: number | null;
  transcriptionLanguageMode?: 'en' | 'auto';
  asrMode?: 'hybrid_free' | 'local_whisper' | 'groq_cloud';
  localWhisperModel?: string;
  endpointing?: Partial<AdaptiveEndpointingConfig>;
}

// ============================================================
// Screen Context Envelope (v1.0) & Multi-Layer Provenance
// ============================================================

export type ScreenTriggerReason =
  | 'startup'
  | 'window_switch'
  | 'tile_diff'
  | 'editor_push'
  | 'manual_refresh'
  | 'question_forced'
  | 'periodic';

export type ScreenTextSource = 'vscode_api' | 'ui_automation' | 'winrt_ocr' | 'vision_crop';

export interface ScreenRegionLine {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  indent_spaces: number;
  has_operator_gap?: boolean;
}

export interface ScreenRegion {
  region_id: string;
  role_hint: 'problem_statement' | 'code_editor' | 'terminal_error' | 'diagram_or_visual' | 'general';
  bounds: { x: number; y: number; w: number; h: number };
  text_source: ScreenTextSource;
  confidence: number;
  formatted_text: string;
  lines: ScreenRegionLine[];
}

export interface EditorBridgeContext {
  verified: true;
  source: 'vscode_api';
  file_name: string;
  language_id: string;
  full_text: string;
  selected_text?: string;
  cursor_line: number;
  updated_at: string;
  diagnostics: Array<{ line: number; severity: string; message: string }>;
}

export interface ScreenContextEnvelope {
  schema_version: '1.0';
  session_id: string;
  sequence_id: number;
  captured_at: string;
  monotonic_ms?: number;
  context_freshness_ms?: number;
  trigger_reason: ScreenTriggerReason;
  active_window: {
    hwnd: string;
    process_name: string;
    title: string;
    app_category: 'ide' | 'browser_coding' | 'meeting' | 'terminal' | 'docs' | 'other';
  };
  display: {
    monitor_id: string;
    width: number;
    height: number;
    scale_factor: number;
  };
  screenshot: {
    screenshot_id: string;
    thumbnail_data_url: string;
    frame_endpoint: string;
    width: number;
    height: number;
    dirty_tiles_count: number;
    dhash: string;
  };
  editor_context?: EditorBridgeContext;
  uia_text?: string;
  detected_regions: ScreenRegion[];
  vision_summary?: string;
  extraction_status: 'complete' | 'partial_ocr' | 'ocr_only_no_vlm' | 'editor_verified' | 'capturing' | 'error';
  processing_time_ms: number;
  warnings: string[];
}

export interface AdbDeviceInfo {
  serial: string;
  state: string;
  model: string;
  reverseBound: boolean;
  lastError?: string;
}

export interface AudioLoopbackStatus {
  active: boolean;
  backend: 'wasapi_loopback' | 'sounddevice_fallback' | 'unavailable';
  deviceName: string;
  deviceIndex?: number | null;
  channel: 'interviewer_loopback' | 'microphone';
  segmentsCaptured: number;
  droppedFrames?: number;
  reconnecting?: boolean;
  restartCount?: number;
  echoMitigationMode?: 'pcm_ref_and_textual' | 'webrtc_aec_and_textual_ref';
  lastError?: string;
}

export interface CompanionSessionInfo {
  sessionId: string;
  startedAt: string;
  port: number;
  bindMode: 'usb_localhost' | 'lan_pin';
  pairingPin?: string;
  adbAvailable: boolean;
  adbPath?: string;
  adbDevices: AdbDeviceInfo[];
  connectedClients: number;
  aiProvider: string;
  activeModel: string;
  verifiedModels: string[];
  asrMode?: 'hybrid_free' | 'local_whisper' | 'groq_cloud';
  ragMode?: 'hybrid_bm25_minilm' | 'hybrid_bm25_ollama' | 'lexical_bm25_only';
  embeddingModel?: string;
  ragCoverage?: { embedded: number; total: number };
  audioLoopback?: AudioLoopbackStatus;
  activeTokensCount?: number;
}

export type ClaimStatus =
  | 'CHECKING'
  | 'SUPPORTED'
  | 'PARTIALLY_SUPPORTED'
  | 'UNSUPPORTED'
  | 'UNVERIFIED';

export type EvidenceCategory =
  | 'personal_kb'
  | 'project_dossier'
  | 'resume'
  | 'source_code_inspection'
  | 'screen_context'
  | 'conversation_history';

export interface ClaimTraceItem {
  claim: string;
  evidenceCategory: EvidenceCategory;
  sourceLabel: string;
  ownershipBoundary: 'candidate_owned' | 'observed_on_screen' | 'conversational_context';
  status: 'SUPPORTED' | 'PARTIALLY_SUPPORTED' | 'UNSUPPORTED' | 'UNVERIFIED';
}

export interface ClaimVerificationResult {
  overallStatus: ClaimStatus;
  summaryBadge: string;
  notes: string[];
  checkedBy: 'deterministic_rules' | 'llm_and_rules' | 'none';
  checkedAt: string;
  generationId?: string;
  claimTrace?: ClaimTraceItem[];
}

export type SpeakerIdentity = 'INTERVIEWER' | 'CANDIDATE' | 'SYSTEM_AUDIO' | 'UNCERTAIN';

export type TranscriptState = 'INTERIM' | 'STABLE' | 'FINAL' | 'REVISED';

export interface SpeakerAttributionResult {
  speaker: SpeakerIdentity;
  confidence: number;
  isAcousticEcho: boolean;
  channel: 'microphone' | 'interviewer_loopback';
  deviceName?: string;
  startMs: number;
  endMs: number;
  reason: string;
}

export interface IncrementalTranscriptEvent {
  utteranceId: string;
  state: TranscriptState;
  text: string;
  previousText?: string;
  stablePrefix: string;
  unstableTail: string;
  speaker: SpeakerIdentity;
  speakerConfidence: number;
  channel: 'microphone' | 'interviewer_loopback';
  startMs: number;
  endMs: number;
  language?: string;
}

export type AnswerLengthMode = 'auto' | 'quick' | 'normal' | 'deep';

export interface InterruptionRecoveryContext {
  previous_question: string;
  candidate_partial_answer: string;
  interruption_question: string;
  screen_sequence: number;
  previous_generation_id: string;
  new_generation_id: string;
}

export interface AdaptiveEndpointingConfig {
  enabled: boolean;
  midSentenceSilenceMs: number;
  multiPartGraceMs: number;
  shortFollowUpSilenceMs: number;
  bargeInSilenceMs: number;
  maxAccumulationMs: number;
  candidateFinalizeSilenceMs?: number;
}

export interface ConversationTurnRecord {
  turn_id: string;
  speaker: SpeakerIdentity;
  channel: 'microphone' | 'interviewer_loopback' | 'typed';
  timestamp_start: string;
  timestamp_end: string;
  monotonic_start_ms: number;
  monotonic_end_ms: number;
  raw_transcript: string;
  corrected_transcript: string;
  turn_status: 'accumulating' | 'finalized' | 'interrupted' | 'backchannel';
  parent_turn_id?: string;
  related_topic?: string;
  interruption_status: 'none' | 'barge_in' | 'interrupted_candidate';
  confidence: number;
  associated_screen_seq?: number;
  source_segments?: Array<{
    seq?: number;
    monotonic_start_ms: number;
    monotonic_end_ms: number;
    text: string;
  }>;
}

export interface ConversationMemorySnapshot {
  activeTopic: string;
  activeProject: string;
  currentRound?: string;
  interviewerFeedback?: string[];
  previousQuestions: Array<{
    generationId: string;
    question: string;
    project?: string;
    timestamp: string;
  }>;
  turns?: ConversationTurnRecord[];
  compactHistorySummary?: string;
  candidateAnswersCount: number;
  technicalDecisions: string[];
  explainedConcepts: string[];
  unresolvedFollowUps: string[];
  activeScreenSequence: number;
  currentGenerationId: string;
}

export interface QualityDimensionScore {
  label: 'Strong' | 'Good' | 'Needs Improvement' | 'Issue Detected';
  note: string;
}

export interface LiveQualityEvaluation {
  relevance: QualityDimensionScore;
  technicalCorrectness: QualityDimensionScore;
  clarity: QualityDimensionScore;
  evidence: QualityDimensionScore;
  completeness: QualityDimensionScore;
  communication: QualityDimensionScore;
  unnecessaryRepetition: { detected: boolean; note: string };
  missingEvidence: string[];
  incorrectStatements: string[];
  suggestedImprovement: string;
  evaluatedAt: string;
}

export type InterviewMode = 'general' | 'coding' | 'system_design' | 'viva';

export type AnswerPivotAction = 'shorter' | 'deeper' | 'star' | 'followups';

export type ConversationPhase =
  | 'IDLE'
  | 'LISTENING'
  | 'INTERVIEWER_SPEAKING'
  | 'AI_GENERATING'
  | 'CANDIDATE_ANSWERING'
  | 'BARGE_IN_DETECTED'
  | 'PINNED';

export interface TurnStateSnapshot {
  phase: ConversationPhase;
  interviewMode: InterviewMode;
  isPinned: boolean;
  activeQuestion: string;
  candidateSpokenBuffer: string;
  coveredAnchors: boolean[];
  lastBargeInText?: string;
  bargeInCount: number;
  turnCount: number;
  updatedAt: string;
  currentGenerationId?: string;
  answerLengthMode?: AnswerLengthMode;
  memory?: ConversationMemorySnapshot;
  lastSpeakerAttribution?: SpeakerAttributionResult;
  uncertainPendingText?: string;
  lastQuality?: LiveQualityEvaluation;
}

export interface SessionDebrief {
  sessionId: string;
  savedAt: string;
  totalQuestions: number;
  bargeInsHandled: number;
  anchorCoveragePercent: number;
  summary: string;
  strengths: string[];
  improvements: string[];
  nextFollowUps: string[];
  qualityCoach?: LiveQualityEvaluation;
}

// ============================================================
// Speech-to-Text
// ============================================================

/** Result of a Whisper transcription run */
export interface TranscriptionResult {
  text: string;
  rawText?: string;
  correctionsApplied?: string[];
  segments: TranscriptionSegment[];
  language: string;
  role?: 'question' | 'answer' | 'filler';
  speaker?: SpeakerIdentity;
  speakerConfidence?: number;
  isAcousticEcho?: boolean;
  isBargeIn?: boolean;
  isBackchannel?: boolean;
  extractedQuestion?: string;
  handledByServer?: boolean;
  channel?: 'microphone' | 'interviewer_loopback';
  transcriptState?: TranscriptState;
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
  screenSeqUsed?: number;
  screenCapturedAt?: string;
  screenshotId?: string;
  screenWindowTitle?: string;
  glanceAnchors?: string[];
  generationId?: string;
  answerLengthUsed?: 'quick' | 'normal' | 'deep';
  deepDetails?: string;
  likelyFollowUps?: string[];
  evidenceSources?: Array<{
    id: string;
    source: string;
    sectionTitle?: string;
    factStatus?: string;
    evidenceCategory?: EvidenceCategory;
    ownershipBoundary?: 'candidate_owned' | 'observed_on_screen' | 'conversational_context';
    excerpt: string;
  }>;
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
  screenSeqUsed?: number;
  screenCapturedAt?: string;
  screenshotId?: string;
  screenSource?: string;
}

export interface CompanionChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  timestamp: string;
  source?: 'typed' | 'voice_interviewer' | 'voice_bargein' | 'coding' | 'pivot';
  generationId?: string;
  glanceAnchors?: string[];
  deepDetails?: string;
  likelyFollowUps?: string[];
  targetLength?: 'quick' | 'normal' | 'deep';
  screenSeqUsed?: number;
  screenWindowTitle?: string;
  evidenceSources?: OllamaResponse['evidenceSources'];
  claimCheck?: ClaimVerificationResult;
  codingSolution?: CodingSolution;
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
  adbDevices?: AdbDeviceInfo[];
  sessionId?: string;
  bindMode?: 'usb_localhost' | 'lan_pin';
  pairingPin?: string;
}

export interface MobileClientMessage {
  type: 'snap_solve' | 'ask_question' | 'set_language' | 'toggle_audio' | 'start_audio' | 'stop_audio' | 'refresh_screen' | 'ping';
  payload?: any;
}

export interface MobileServerMessage {
  type:
    | 'transcript_update'
    | 'coach_start'
    | 'coach_stream'
    | 'coach_done'
    | 'coding_stream'
    | 'coding_done'
    | 'coding_status'
    | 'screen_context_update'
    | 'session_info'
    | 'claim_check_result'
    | 'turn_state_update'
    | 'transcript_state_update'
    | 'quality_coach_update'
    | 'chat_history_sync'
    | 'chat_reset'
    | 'status_update'
    | 'error'
    | 'audio_level'
    | 'vad_state';
  payload: any;
  msgId?: number;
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

  // Screen Context & Session
  SCREEN_GET_CONTEXT: 'screen:getContext',
  SCREEN_REFRESH_CONTEXT: 'screen:refreshContext',
  SCREEN_CONTEXT_UPDATED: 'screen:contextUpdated',
  SESSION_GET_INFO: 'session:getInfo',
  SESSION_REVOKE_TOKENS: 'session:revokeTokens',
  SESSION_ROTATE_PIN: 'session:rotatePin',
  SESSION_GENERATE_SUMMARY: 'session:generateSummary',
  ADB_OPEN_COMPANION: 'adb:openCompanion',
  CLAIM_CHECK_RESULT: 'claim:result',

  // Conversational Turn & Barge-In Engine
  TURN_GET_STATE: 'turn:getState',
  TURN_STATE_UPDATE: 'turn:stateUpdate',
  TURN_SET_PIN: 'turn:setPin',
  TURN_SET_MODE: 'turn:setMode',
  TURN_SET_LENGTH_MODE: 'turn:setLengthMode',
  TURN_PIVOT_ANSWER: 'turn:pivotAnswer',
  MEMORY_GET_SNAPSHOT: 'memory:getSnapshot',
  QUALITY_GET_LATEST: 'quality:getLatest',
  CHAT_GET_HISTORY: 'chat:getHistory',
  CHAT_RESET: 'chat:reset',

  // WASAPI System Audio Loopback
  AUDIO_LOOPBACK_START: 'audio:loopbackStart',
  AUDIO_LOOPBACK_STOP: 'audio:loopbackStop',
  AUDIO_LOOPBACK_STATUS: 'audio:loopbackStatus',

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

export interface AudioChunkMeta {
  seq?: number;
  startMs?: number;
  endMs?: number;
  monoStartMs?: number;
  monoEndMs?: number;
}

/** Typed API exposed to the renderer via contextBridge */
export interface ElectronAPI {
  // Audio
  startAudio: (deviceId?: string) => Promise<{ success: boolean; error?: string }>;
  stopAudio: () => Promise<{ success: boolean }>;
  sendAudioChunk: (chunk: ArrayBuffer, meta?: AudioChunkMeta) => Promise<TranscriptionResult | null>;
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

  // Ollama / Groq Coach
  generateResponse: (
    prompt: string,
    context?: string,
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
    }
  ) => Promise<OllamaResponse>;
  checkOllamaHealth: () => Promise<OllamaHealthStatus>;
  onOllamaStart?: (callback: (data: any) => void) => () => void;
  onOllamaStream: (callback: (chunk: string) => void) => () => void;
  onOllamaDone?: (callback: (response: string | OllamaResponse) => void) => () => void;
  onClaimCheckResult?: (callback: (result: ClaimVerificationResult) => void) => () => void;

  // Conversational Turn & Barge-In Controls
  getTurnState?: () => Promise<TurnStateSnapshot>;
  onTurnStateUpdate?: (callback: (state: TurnStateSnapshot) => void) => () => void;
  setTurnPin?: (pinned: boolean) => Promise<TurnStateSnapshot>;
  setInterviewMode?: (mode: InterviewMode) => Promise<TurnStateSnapshot>;
  setAnswerLengthMode?: (mode: AnswerLengthMode) => Promise<TurnStateSnapshot>;
  pivotLastAnswer?: (action: AnswerPivotAction) => Promise<OllamaResponse>;
  generateSessionSummary?: () => Promise<SessionDebrief>;
  getConversationMemory?: () => Promise<ConversationMemorySnapshot | null>;
  getLatestQuality?: () => Promise<LiveQualityEvaluation | null>;
  onTranscriptStateUpdate?: (callback: (ev: IncrementalTranscriptEvent) => void) => () => void;
  onQualityCoachUpdate?: (callback: (ev: LiveQualityEvaluation) => void) => () => void;
  getChatHistory?: () => Promise<CompanionChatMessage[]>;
  resetChat?: () => Promise<TurnStateSnapshot>;
  onChatHistorySync?: (callback: (messages: CompanionChatMessage[]) => void) => () => void;
  onChatReset?: (callback: () => void) => () => void;

  // Live Coding & Screen Analysis
  solveCodingScreen: (language?: string, customPrompt?: string) => Promise<CodingSolution>;
  onCodingStream: (callback: (chunk: string) => void) => () => void;
  onCodingResponse: (callback: (solution: CodingSolution) => void) => () => void;

  // Live Screen Context & Session
  getScreenContext?: () => Promise<ScreenContextEnvelope | null>;
  refreshScreenContext?: (forceOcr?: boolean) => Promise<ScreenContextEnvelope>;
  onScreenContextUpdate?: (callback: (env: ScreenContextEnvelope) => void) => () => void;
  getSessionInfo?: () => Promise<CompanionSessionInfo>;
  openOnAndroidPhone?: (url?: string) => Promise<{ launched: number; errors: string[] }>;
  revokeMobileSessions?: (all?: boolean) => Promise<{ success: boolean; revoked: number }>;
  rotatePairingPin?: () => Promise<{ success: boolean; pairingPin: string }>;
  startAudioLoopback?: (deviceIndex?: number) => Promise<AudioLoopbackStatus>;
  stopAudioLoopback?: () => Promise<AudioLoopbackStatus>;
  getAudioLoopbackStatus?: () => Promise<AudioLoopbackStatus>;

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
