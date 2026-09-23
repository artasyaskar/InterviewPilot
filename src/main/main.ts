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
import { TranscriptionService } from './services/transcriptionService';
import { StorageService } from './services/storageService';
import { CaptureResearchService } from './services/captureResearchService';
import { KnowledgeService } from './services/knowledgeService';
import { ResponseCache } from './services/responseCache';
import { ContextBuilder } from './services/contextBuilder';
import { ScreenCaptureService } from './services/screenCaptureService';
import { CodeSolverService } from './services/codeSolverService';
import { MobileServer } from './services/mobileServer';
import { IPC_CHANNELS } from '../shared/types';
import type { Profile, Settings, Session, ProjectEntry, GenerationMetrics } from '../shared/types';
import { classifyUtterance } from '../shared/speechClassifier';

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
const codeSolverService = new CodeSolverService();
const mobileServer = new MobileServer();

// Conversational Turn-Taking & Echo State
let currentActiveSuggestion = '';
let currentActiveQuestion = '';

/** Returns the active AI service based on user settings */
async function getActiveAIService() {
  const settings = await storageService.getSettings();
  if (settings.aiProvider === 'groq' && settings.groqApiKey) {
    return { service: groqService, provider: 'groq' as const };
  }
  return { service: ollamaService, provider: 'ollama' as const };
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
    mobileServer.broadcast({ type: 'vad_state', payload: { state } });
  });

  ipcMain.handle(IPC_CHANNELS.AUDIO_CHUNK, async (_event, chunk: ArrayBuffer) => {
    try {
      const buffer = Buffer.from(chunk);
      const result = await transcriptionService.transcribe(buffer);

      if (result && result.text) {
        const classification = classifyUtterance(result.text, {
          activeSuggestion: currentActiveSuggestion,
          activeQuestion: currentActiveQuestion,
          hasActiveSuggestion: Boolean(currentActiveSuggestion && currentActiveSuggestion.length > 10),
        });

        console.log(`[TurnClassifier] Transcribed: "${result.text.slice(0, 45)}..." -> Role: ${classification.role.toUpperCase()} (confidence: ${classification.confidence}, reason: ${classification.reason})`);

        if (classification.role === 'question') {
          currentActiveQuestion = result.text;
          currentActiveSuggestion = ''; // Reset suggestion when interviewer asks a new question
        }

        mobileServer.broadcast({
          type: 'transcript_update',
          payload: {
            id: `tr_${Date.now()}`,
            type: classification.role,
            text: result.text,
            timestamp: new Date().toISOString(),
          },
        });

        return {
          ...result,
          role: classification.role,
          classification,
        };
      }

      return result;
    } catch (error) {
      console.error('[Transcription] Failed:', error);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_CHANNELS.TRANSCRIPTION_ERROR, String(error));
      }
      return null;
    }
  });

  ipcMain.handle(IPC_CHANNELS.OLLAMA_GENERATE, async (_event, prompt: string, _contextDummy?: string, chatHistory?: any[]) => {
    currentActiveQuestion = prompt;
    currentActiveSuggestion = '';
    const totalStartTime = Date.now();
    try {
      // 1. Check local response cache first (only if no chat history to avoid stale answers)
      if (!chatHistory || chatHistory.length === 0) {
        const cached = responseCache.get(prompt);
        if (cached) {
          // Resolve instantly for cached hits
          return cached.response;
        }
      }

      const profile = await storageService.getProfile();
      
      // 2. Multi-turn topic resolution & knowledge base retrieval
      const retrievalStartTime = Date.now();
      const { searchQuery, activeTopic, isFollowUp } = contextBuilder.resolveQueryWithHistory(prompt, chatHistory);
      const matches = await knowledgeService.search(searchQuery, 8);
      
      // 3. Detect intent and compile token-bounded targeted context
      const intent = contextBuilder.detectIntent(searchQuery, profile);
      const { contextString, chunksCount } = contextBuilder.buildContext(prompt, intent, profile, matches, activeTopic, isFollowUp);
      const retrievalTimeMs = Date.now() - retrievalStartTime;

      console.log(`[AI] Intent: ${intent}. Topic: ${activeTopic || 'General'}. FollowUp: ${isFollowUp}. Retrieved: ${chunksCount} context chunks in ${retrievalTimeMs} ms.`);

      const settings = await storageService.getSettings();
      const { service, provider } = await getActiveAIService();

      // 4. Generate response via active provider
      // Keep only the last 4 messages (2 turns: 2 user, 2 assistant) to avoid exceeding free-tier API token limits (TPM)
      const prunedHistory = chatHistory ? chatHistory.slice(-4) : [];
      console.log(`[AI] Using provider: ${provider} (chatHistory length: ${chatHistory?.length || 0}, pruned to: ${prunedHistory.length})`);
      const generationStartTime = Date.now();

      // Notify UI that generation has started for this prompt
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('ollama:start', prompt);
      }
      mobileServer.broadcast({
        type: 'coach_start',
        payload: { prompt },
      });

      const response = await service.generateResponse(prompt, contextString, profile, (chunk) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IPC_CHANNELS.OLLAMA_STREAM, chunk);
        }
        mobileServer.broadcast({
          type: 'coach_stream',
          payload: chunk,
        });
      }, settings.answerMode, prunedHistory);

      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('ollama:done', response.response);
      }
      currentActiveSuggestion = response.response;
      mobileServer.broadcast({
        type: 'coach_done',
        payload: response.response,
      });
      const generationTimeMs = Date.now() - generationStartTime;
      const totalTimeMs = Date.now() - totalStartTime;

      // 5. Structure and attach metrics
      const metrics: GenerationMetrics = {
        promptSize: contextString.length,
        retrievedChunksCount: chunksCount,
        retrievalTimeMs,
        generationTimeMs,
        totalTimeMs,
        cacheHit: false
      };

      const responseWithMetrics = {
        ...response,
        metrics
      };

      // 6. Cache the final result
      responseCache.set(prompt, responseWithMetrics);

      return responseWithMetrics;
    } catch (error) {
      console.error('[Ollama] Generation failed:', error);
      throw error;
    }
  });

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
    return storageService.getSettings();
  });

  ipcMain.handle(IPC_CHANNELS.SETTINGS_UPDATE, async (_event, settings: Partial<Settings>) => {
    try {
      const current = await storageService.getSettings();
      const updated: Settings = { ...current, ...settings };
      await storageService.saveSettings(updated);

      // Apply runtime configuration changes
      ollamaService.configure(updated);
      groqService.configure(updated);
      transcriptionService.configure(updated);

      // Apply content protection to the main window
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

      // Persist the setting
      const settings = await storageService.getSettings();
      settings.contentProtection = enabled;
      await storageService.saveSettings(settings);

      return { success: true };
    }
    return { success: false, error: 'Main window not available' };
  });

  // --- Session Handlers ---

  // --- Coding & Screen Analysis Handlers ---

  ipcMain.handle(IPC_CHANNELS.CODING_SOLVE_SCREEN, async (_event, language = 'python') => {
    try {
      console.log(`[CodingSolve] Initiating screen solve for language: ${language}...`);
      mobileServer.broadcast({
        type: 'coding_status',
        payload: { status: 'analyzing', message: 'Analyzing laptop screen...' },
      });

      const snapshot = await screenCaptureService.capturePrimaryScreen();
      const solution = await codeSolverService.solveFromImage(snapshot.dataUrl, language, (chunk) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IPC_CHANNELS.CODING_STREAM, chunk);
        }
        mobileServer.broadcast({
          type: 'coding_stream',
          payload: chunk,
        });
      });

      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_CHANNELS.CODING_RESPONSE, solution);
      }
      mobileServer.broadcast({
        type: 'coding_done',
        payload: solution,
      });

      return solution;
    } catch (error: any) {
      console.error('[CodingSolve] Failed:', error);
      mobileServer.broadcast({
        type: 'error',
        payload: { message: error.message || String(error) },
      });
      throw error;
    }
  });

  // --- Mobile Companion Server Handlers ---

  ipcMain.handle(IPC_CHANNELS.MOBILE_GET_STATUS, async () => {
    return mobileServer.getStatus();
  });

  ipcMain.handle(IPC_CHANNELS.MOBILE_START_SERVER, async (_event, port = 3000) => {
    return mobileServer.start(port);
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
  // 1. Initialize storage (creates data directories and default files)
  await storageService.initialize();

  // 2. Load persisted settings and configure services
  const settings = await storageService.getSettings();
  ollamaService.configure(settings);
  groqService.configure(settings);
  codeSolverService.configure(settings);
  transcriptionService.configure(settings);
  knowledgeService.configure(settings);

  // Setup Mobile Server Handlers
  mobileServer.getSettingsHandler = () => storageService.getSettings();
  mobileServer.saveSettingsHandler = async (newSettings) => {
    const current = await storageService.getSettings();
    const updated = { ...current, ...newSettings };
    await storageService.saveSettings(updated);
    ollamaService.configure(updated);
    groqService.configure(updated);
    codeSolverService.configure(updated);
    transcriptionService.configure(updated);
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
  mobileServer.checkHealthHandler = async () => {
    const { service } = await getActiveAIService();
    return service.healthCheck();
  };

  mobileServer.onSnapSolve = async (language = 'python') => {
    console.log(`[MobileServer] Remote SnapSolve triggered for: ${language}`);
    const snapshot = await screenCaptureService.capturePrimaryScreen();
    const solution = await codeSolverService.solveFromImage(snapshot.dataUrl, language, (chunk) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_CHANNELS.CODING_STREAM, chunk);
      }
      mobileServer.broadcast({ type: 'coding_stream', payload: chunk });
    });
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC_CHANNELS.CODING_RESPONSE, solution);
    }
    mobileServer.broadcast({ type: 'coding_done', payload: solution });
    return solution;
  };

  mobileServer.onAskQuestion = async (prompt: string, context?: string, chatHistory?: any[]) => {
    console.log(`[MobileServer] Remote question asked: "${prompt}"`);
    currentActiveQuestion = prompt;
    currentActiveSuggestion = '';
    const { service } = await getActiveAIService();
    const currentProfile = await storageService.getProfile();
    const currentSettings = await storageService.getSettings();
    const { searchQuery, activeTopic, isFollowUp } = contextBuilder.resolveQueryWithHistory(prompt, chatHistory);
    const matches = await knowledgeService.search(searchQuery, 8);
    const intent = contextBuilder.detectIntent(searchQuery, currentProfile);
    const { contextString } = contextBuilder.buildContext(prompt, intent, currentProfile, matches, activeTopic, isFollowUp);

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('ollama:start', prompt);
    }
    mobileServer.broadcast({ type: 'coach_start', payload: { prompt } });

    const prunedHistory = chatHistory ? chatHistory.slice(-4) : [];
    const resp = await service.generateResponse(prompt, context || contextString, currentProfile, (chunk) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(IPC_CHANNELS.OLLAMA_STREAM, chunk);
      }
      mobileServer.broadcast({ type: 'coach_stream', payload: chunk });
    }, currentSettings.answerMode, prunedHistory);

    currentActiveSuggestion = resp.response;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('ollama:done', resp.response);
    }
    mobileServer.broadcast({ type: 'coach_done', payload: resp.response });
    return resp;
  };

  // Remote Audio Controls from Mobile Client
  mobileServer.onStartAudio = (deviceId) => {
    console.log(`[MobileServer] Remote command: Start Audio (${deviceId || 'default'})`);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('remote:audio:start', deviceId);
    }
  };

  mobileServer.onStopAudio = () => {
    console.log('[MobileServer] Remote command: Stop Audio');
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('remote:audio:stop');
    }
  };

  mobileServer.onToggleAudio = () => {
    console.log('[MobileServer] Remote command: Toggle Audio');
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('remote:audio:toggle');
    }
  };

  // Start Mobile Companion Server on port 3000
  await mobileServer.start(3000);

  const activeProvider = settings.aiProvider === 'groq' && settings.groqApiKey
    ? `Groq (${settings.groqModel || 'openai/gpt-oss-120b'})`
    : 'Ollama (local)';
  console.log(`[InterviewPilot] Active AI Provider: ${activeProvider}`);

  // Sync knowledge base on startup with candidate profile and my_data folder
  const profile = await storageService.getProfile();
  const myDataPath = path.join(process.cwd(), 'my_data');
  knowledgeService.syncProfile(profile, myDataPath).catch((e) => {
    console.error('[Knowledge Base] Startup sync failed:', e);
  });

  // 3. Register IPC handlers before any window is created
  registerIpcHandlers();

  // 4. Check for Headless / Stealth Flag
  const isHeadless = process.argv.includes('--headless') || process.argv.includes('--stealth');

  // Create main window (in stealth mode, keep it running invisibly for mic & background processing)
  mainWindow = createMainWindow(isHeadless);

  if (isHeadless) {
    mainWindow.hide();
    mainWindow.setSkipTaskbar(true);
    console.log(`\n======================================================`);
    console.log(`[InterviewPilot] 🥷 STEALTH HEADLESS MODE ACTIVE`);
    console.log(`Zero windows on laptop screen. Full app running on smartphone!`);
    console.log(`======================================================\n`);
  } else {
    // 5. Apply content protection if previously enabled
    if (settings.contentProtection) {
      mainWindow.setContentProtection(true);
    }
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // macOS convention: re-create window when dock icon is clicked
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && !isHeadless) {
      mainWindow = createMainWindow();
    }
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
