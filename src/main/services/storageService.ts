/**
 * InterviewPilot — Storage Service
 *
 * File-based persistence using JSON files in the data/ directory.
 * Handles:
 * - Profile (data/profile.json)
 * - Settings (data/settings.json)
 * - Sessions (data/sessions/*.json)
 *
 * Uses atomic writes (write to .tmp then rename) to prevent
 * data corruption from crashes during write operations.
 */

import { app } from 'electron';
import fs from 'fs';
import path from 'path';
import type { Profile, Settings, Session } from '../../shared/types';

// ============================================================
// Default Data
// ============================================================

const DEFAULT_SETTINGS: Settings = {
  ollamaUrl: 'http://localhost:11434',
  modelName: 'llama3.2:3b',
  microphoneId: 'default',
  theme: 'dark',
  contentProtection: false,
  autoStart: false,
  pythonPath: 'python',
  whisperModel: 'tiny',
  answerMode: 'medium',
  aiProvider: 'groq',
  groqApiKey: '',
  groqModel: 'llama-3.1-8b-instant',
};

const DEFAULT_PROFILE: Profile = {
  name: '',
  headline: '',
  about: '',
  githubUsername: '',
  education: '',
  skills: [],
  skillsMatrix: [],
  projects: [],
  experience: [],
  achievements: [],
  starStories: [],
  careerGoals: {
    shortTerm: '',
    longTerm: '',
    targetRoles: [],
    preferredTech: [],
  },
  certifications: [],
  fullResumeText: '',
  linkedinText: '',
};

// ============================================================
// Storage Service
// ============================================================

export class StorageService {
  private dataDir: string;
  private sessionsDir: string;
  private profilePath: string;
  private settingsPath: string;

  getDataDir(): string {
    return this.dataDir;
  }

  constructor() {
    // In dev mode, use the project's data/ directory for easy inspection.
    // In production, use Electron's userData path for proper installation.
    const isDev = !app.isPackaged;

    if (isDev) {
      this.dataDir = path.join(process.cwd(), 'data');
    } else {
      this.dataDir = path.join(app.getPath('userData'), 'data');
    }

    this.sessionsDir = path.join(this.dataDir, 'sessions');
    this.profilePath = path.join(this.dataDir, 'profile.json');
    this.settingsPath = path.join(this.dataDir, 'settings.json');
  }

  /**
   * Initialize storage directories and create default files.
   * Must be called once during app startup before any read/write operations.
   */
  async initialize(): Promise<void> {
    this.ensureDir(this.dataDir);
    this.ensureDir(this.sessionsDir);

    // Create default files if they don't exist yet
    if (!fs.existsSync(this.profilePath)) {
      this.writeJson(this.profilePath, DEFAULT_PROFILE);
    }
    if (!fs.existsSync(this.settingsPath)) {
      this.writeJson(this.settingsPath, DEFAULT_SETTINGS);
    }

    console.log(`[Storage] Initialized at: ${this.dataDir}`);
  }

  // --- Profile ---

  async getProfile(): Promise<Profile> {
    try {
      const stored = this.readJson<Partial<Profile>>(this.profilePath);
      return { ...DEFAULT_PROFILE, ...stored };
    } catch {
      return { ...DEFAULT_PROFILE };
    }
  }

  async saveProfile(profile: Profile): Promise<void> {
    this.writeJson(this.profilePath, profile);
  }

  // --- Settings ---

  async getSettings(): Promise<Settings> {
    try {
      const stored = this.readJson<Partial<Settings>>(this.settingsPath);
      // Merge with defaults to ensure all fields are present
      // (handles upgrades when new settings are added)
      return { ...DEFAULT_SETTINGS, ...stored };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  async saveSettings(settings: Settings): Promise<void> {
    this.writeJson(this.settingsPath, settings);
  }

  // --- Sessions ---

  async listSessions(): Promise<Session[]> {
    try {
      const files = fs
        .readdirSync(this.sessionsDir)
        .filter((f) => f.endsWith('.json'))
        .sort()
        .reverse(); // Most recent first

      const sessions: Session[] = [];
      for (const file of files) {
        try {
          const session = this.readJson<Session>(
            path.join(this.sessionsDir, file)
          );
          sessions.push(session);
        } catch (error) {
          console.warn(`[Storage] Skipping corrupt session ${file}:`, error);
        }
      }

      return sessions;
    } catch {
      return [];
    }
  }

  async saveSession(session: Session): Promise<void> {
    const filename = `session_${session.id}.json`;
    this.writeJson(path.join(this.sessionsDir, filename), session);
  }

  async deleteSession(id: string): Promise<void> {
    const filename = `session_${id}.json`;
    const filepath = path.join(this.sessionsDir, filename);

    if (fs.existsSync(filepath)) {
      fs.unlinkSync(filepath);
    }
  }

  // --- Helpers ---

  private ensureDir(dirPath: string): void {
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }
  }

  private readJson<T>(filePath: string): T {
    const content = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(content) as T;
  }

  /**
   * Atomic write: writes to a .tmp file first, then renames.
   * Prevents data corruption if the process crashes mid-write.
   */
  private writeJson(filePath: string, data: unknown): void {
    const tempPath = `${filePath}.tmp`;
    const content = JSON.stringify(data, null, 2);

    fs.writeFileSync(tempPath, content, 'utf-8');
    fs.renameSync(tempPath, filePath);
  }
}
