/**
 * InterviewPilot — SettingsPage
 *
 * Tabbed settings interface with:
 * - General: Ollama config (URL + health check), theme, content protection
 * - Profile: Name, education, skills, achievements editor
 * - Advanced: Python path, Whisper model, microphone defaults
 */

import React, { useState, useEffect } from 'react';
import type { Settings, Profile } from '../../shared/types';

interface SettingsPageProps {
  settings: Settings | null;
  onSettingsChange: (settings: Settings) => void;
}

type TabId = 'general' | 'profile' | 'advanced';

export default function SettingsPage({
  settings: propSettings,
  onSettingsChange,
}: SettingsPageProps) {
  const [settings, setSettings] = useState<Settings | null>(propSettings);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState('');
  const [ollamaStatus, setOllamaStatus] = useState<
    'checking' | 'connected' | 'disconnected'
  >('checking');
  const [activeTab, setActiveTab] = useState<TabId>('general');

  // Load settings and profile on mount
  useEffect(() => {
    const load = async () => {
      try {
        const [s, p] = await Promise.all([
          window.electronAPI.getSettings(),
          window.electronAPI.getProfile(),
        ]);
        setSettings(s);
        setProfile(p);
      } catch (err) {
        console.error('Failed to load settings:', err);
      }
    };
    load();
  }, []);

  // Check Ollama connection when URL changes
  useEffect(() => {
    const check = async () => {
      setOllamaStatus('checking');
      try {
        const status = await window.electronAPI.checkOllamaHealth();
        setOllamaStatus(
          status.status === 'connected' ? 'connected' : 'disconnected'
        );
      } catch {
        setOllamaStatus('disconnected');
      }
    };
    check();
  }, [settings?.ollamaUrl]);

  const showSaveMessage = (msg: string) => {
    setSaveMessage(msg);
    setTimeout(() => setSaveMessage(''), 3000);
  };

  const handleSaveSettings = async () => {
    if (!settings) return;
    setSaving(true);
    try {
      await window.electronAPI.updateSettings(settings);
      onSettingsChange(settings);
      showSaveMessage('Settings saved successfully!');
    } catch {
      showSaveMessage('Failed to save settings');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveProfile = async () => {
    if (!profile) return;
    setSaving(true);
    try {
      await window.electronAPI.saveProfile(profile);
      showSaveMessage('Profile saved successfully!');
    } catch {
      showSaveMessage('Failed to save profile');
    } finally {
      setSaving(false);
    }
  };

  if (!settings || !profile) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-accent border-t-transparent" />
      </div>
    );
  }

  const tabs: { id: TabId; label: string }[] = [
    { id: 'general', label: 'General' },
    { id: 'profile', label: 'Profile' },
    { id: 'advanced', label: 'Advanced' },
  ];

  return (
    <div className="mx-auto max-w-3xl animate-fade-in p-8">
      <h1 className="mb-6 text-2xl font-bold text-slate-100">Settings</h1>

      {/* Tab Navigation */}
      <div className="mb-6 flex gap-1 rounded-lg bg-surface-100 p-1">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            id={`settings-tab-${tab.id}`}
            onClick={() => setActiveTab(tab.id)}
            className={`flex-1 rounded-md px-4 py-2 text-sm font-medium transition-all ${
              activeTab === tab.id
                ? 'bg-surface-300 text-slate-100 shadow-sm'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Save Message Toast */}
      {saveMessage && (
        <div
          className={`mb-4 animate-fade-in rounded-lg border px-4 py-2 text-sm ${
            saveMessage.includes('Failed')
              ? 'border-red-500/20 bg-red-500/10 text-red-300'
              : 'border-emerald-500/20 bg-emerald-500/10 text-emerald-300'
          }`}
        >
          {saveMessage}
        </div>
      )}

      {/* ======== General Tab ======== */}
      {activeTab === 'general' && (
        <div className="animate-fade-in space-y-6">
          {/* AI Provider Selection */}
          <section className="rounded-xl border border-accent/30 bg-accent/5 p-6">
            <h2 className="mb-1 text-lg font-semibold text-slate-200">
              AI Provider
            </h2>
            <p className="mb-4 text-xs text-slate-500">
              Groq is a free cloud API that is ~60× faster than local Ollama on CPU-only machines.
            </p>
            <div className="space-y-4">
              {/* Provider Toggle */}
              <div className="flex gap-3">
                <button
                  id="btn-provider-ollama"
                  onClick={() => setSettings({ ...settings, aiProvider: 'ollama' })}
                  className={`flex-1 rounded-lg border px-4 py-3 text-sm font-medium transition-all ${
                    (settings.aiProvider || 'ollama') === 'ollama'
                      ? 'border-accent bg-accent/20 text-accent-light'
                      : 'border-surface-300/50 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  🖥️ Local Ollama
                  <p className="mt-0.5 text-[10px] font-normal text-slate-500">~60s on i5 CPU</p>
                </button>
                <button
                  id="btn-provider-groq"
                  onClick={() => setSettings({ ...settings, aiProvider: 'groq' })}
                  className={`flex-1 rounded-lg border px-4 py-3 text-sm font-medium transition-all ${
                    settings.aiProvider === 'groq'
                      ? 'border-emerald-400/50 bg-emerald-400/10 text-emerald-300'
                      : 'border-surface-300/50 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  ⚡ Groq Cloud API
                  <p className="mt-0.5 text-[10px] font-normal text-slate-500">~0.5–1s, Free tier</p>
                </button>
              </div>

              {/* Groq Config (only shown when Groq is selected) */}
              {settings.aiProvider === 'groq' && (
                <div className="space-y-3 rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-4">
                  <div>
                    <label className="mb-1.5 block text-sm font-medium text-slate-400">
                      Groq API Key
                    </label>
                    <input
                      id="input-groq-api-key"
                      type="password"
                      value={settings.groqApiKey || ''}
                      onChange={(e) => setSettings({ ...settings, groqApiKey: e.target.value })}
                      className="input-field font-mono"
                      placeholder="gsk_..."
                    />
                    <p className="mt-1 text-xs text-slate-500">
                      Get a free key at{' '}
                      <a
                        href="https://console.groq.com"
                        target="_blank"
                        rel="noreferrer"
                        className="text-emerald-400 underline hover:text-emerald-300"
                      >
                        console.groq.com
                      </a>
                    </p>
                  </div>
                  <div>
                    <label className="mb-1.5 block text-sm font-medium text-slate-400">
                      Groq Model
                    </label>
                    <select
                      id="select-groq-model"
                      value={settings.groqModel || 'llama-3.1-8b-instant'}
                      onChange={(e) => setSettings({ ...settings, groqModel: e.target.value })}
                      className="input-field bg-surface-100 text-slate-300 w-full"
                    >
                      <option value="llama-3.1-8b-instant">llama-3.1-8b-instant (Fastest, Free)</option>
                      <option value="llama3-70b-8192">llama3-70b-8192 (Better quality, Free)</option>
                      <option value="mixtral-8x7b-32768">mixtral-8x7b-32768 (Balanced, Free)</option>
                      <option value="gemma2-9b-it">gemma2-9b-it (Google model, Free)</option>
                    </select>
                  </div>
                </div>
              )}
            </div>
          </section>

          {/* Ollama Configuration */}
          <section className="rounded-xl border border-surface-300/50 bg-surface-50/30 p-6">
            <h2 className="mb-4 text-lg font-semibold text-slate-200">
              Ollama Configuration
            </h2>
            <div className="space-y-4">
              <div>
                <label className="mb-1.5 block text-sm font-medium text-slate-400">
                  Ollama URL
                </label>
                <div className="flex gap-2">
                  <input
                    id="input-ollama-url"
                    type="text"
                    value={settings.ollamaUrl}
                    onChange={(e) =>
                      setSettings({ ...settings, ollamaUrl: e.target.value })
                    }
                    className="input-field flex-1"
                    placeholder="http://localhost:11434"
                  />
                  <div
                    className={`flex items-center gap-1.5 rounded-lg border px-3 text-xs font-medium ${
                      ollamaStatus === 'connected'
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-400'
                        : ollamaStatus === 'checking'
                        ? 'border-amber-500/30 bg-amber-500/10 text-amber-400'
                        : 'border-red-500/30 bg-red-500/10 text-red-400'
                    }`}
                  >
                    <div
                      className={`h-1.5 w-1.5 rounded-full ${
                        ollamaStatus === 'connected'
                          ? 'bg-emerald-400'
                          : ollamaStatus === 'checking'
                          ? 'animate-pulse bg-amber-400'
                          : 'bg-red-400'
                      }`}
                    />
                    {ollamaStatus === 'checking'
                      ? 'Checking...'
                      : ollamaStatus === 'connected'
                      ? 'Connected'
                      : 'Offline'}
                  </div>
                </div>
              </div>

              <div>
                <label className="mb-1.5 block text-sm font-medium text-slate-400">
                  Model Name
                </label>
                <input
                  id="input-model-name"
                  type="text"
                  value={settings.modelName}
                  onChange={(e) =>
                    setSettings({ ...settings, modelName: e.target.value })
                  }
                  className="input-field"
                  placeholder="llama3.2:3b"
                />
                <p className="mt-1 text-xs text-slate-600">
                  Run: ollama pull {settings.modelName}
                </p>
              </div>

              <div>
                <label className="mb-1.5 block text-sm font-medium text-slate-400">
                  Answer Generation Mode
                </label>
                <select
                  value={settings.answerMode || 'medium'}
                  onChange={(e) =>
                    setSettings({ ...settings, answerMode: e.target.value as any })
                  }
                  className="input-field bg-surface-100 border-surface-300 text-slate-300 w-full"
                >
                  <option value="short">Short (approx. 100 words max)</option>
                  <option value="medium">Medium (approx. 200 words max)</option>
                  <option value="detailed">Detailed (approx. 300 words max)</option>
                </select>
                <p className="mt-1 text-xs text-slate-500">
                  Shorter answers reduce local generation latency significantly on lower-end CPUs.
                </p>
              </div>
            </div>
          </section>

          {/* Appearance */}
          <section className="rounded-xl border border-surface-300/50 bg-surface-50/30 p-6">
            <h2 className="mb-4 text-lg font-semibold text-slate-200">
              Appearance
            </h2>
            <div>
              <label className="mb-1.5 block text-sm font-medium text-slate-400">
                Theme
              </label>
              <select
                value={settings.theme}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    theme: e.target.value as 'dark' | 'light',
                  })
                }
                className="input-field"
              >
                <option value="dark">Dark</option>
                <option value="light">Light (Coming Soon)</option>
              </select>
            </div>
          </section>

          {/* Security */}
          <section className="rounded-xl border border-surface-300/50 bg-surface-50/30 p-6">
            <h2 className="mb-4 text-lg font-semibold text-slate-200">
              Security
            </h2>
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm font-medium text-slate-300">
                  Content Protection
                </p>
                <p className="text-xs text-slate-500">
                  Prevent window content from being captured in screenshots
                </p>
              </div>
              <button
                id="toggle-content-protection"
                onClick={() =>
                  setSettings({
                    ...settings,
                    contentProtection: !settings.contentProtection,
                  })
                }
                className={`relative h-6 w-11 rounded-full transition-colors ${
                  settings.contentProtection ? 'bg-accent' : 'bg-surface-400'
                }`}
              >
                <div
                  className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow-sm transition-transform ${
                    settings.contentProtection
                      ? 'translate-x-5'
                      : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>
          </section>

          <button
            onClick={handleSaveSettings}
            disabled={saving}
            className="btn-primary w-full disabled:opacity-50"
          >
            {saving ? 'Saving...' : 'Save Settings'}
          </button>
        </div>
      )}

      {/* ======== Profile Tab ======== */}
      {activeTab === 'profile' && (
        <div className="animate-fade-in space-y-6">
          <section className="rounded-xl border border-surface-300/50 bg-surface-50/30 p-6">
            <h2 className="mb-4 text-lg font-semibold text-slate-200">
              Personal Information
            </h2>
            <div className="space-y-4">
              <div>
                <label className="mb-1.5 block text-sm font-medium text-slate-400">
                  Name
                </label>
                <input
                  type="text"
                  value={profile.name}
                  onChange={(e) =>
                    setProfile({ ...profile, name: e.target.value })
                  }
                  className="input-field"
                  placeholder="Your full name"
                />
              </div>
              <div>
                <label className="mb-1.5 block text-sm font-medium text-slate-400">
                  Education
                </label>
                <input
                  type="text"
                  value={profile.education}
                  onChange={(e) =>
                    setProfile({ ...profile, education: e.target.value })
                  }
                  className="input-field"
                  placeholder="e.g., BS Computer Science, MIT"
                />
              </div>
              <div>
                <label className="mb-1.5 block text-sm font-medium text-slate-400">
                  Skills (comma-separated)
                </label>
                <input
                  type="text"
                  value={profile.skills.join(', ')}
                  onChange={(e) =>
                    setProfile({
                      ...profile,
                      skills: e.target.value
                        .split(',')
                        .map((s) => s.trim())
                        .filter(Boolean),
                    })
                  }
                  className="input-field"
                  placeholder="React, TypeScript, Node.js, Python..."
                />
              </div>
              <div>
                <label className="mb-1.5 block text-sm font-medium text-slate-400">
                  Achievements (comma-separated)
                </label>
                <input
                  type="text"
                  value={profile.achievements.join(', ')}
                  onChange={(e) =>
                    setProfile({
                      ...profile,
                      achievements: e.target.value
                        .split(',')
                        .map((s) => s.trim())
                        .filter(Boolean),
                    })
                  }
                  className="input-field"
                  placeholder="Hackathon winner, Published paper..."
                />
              </div>
            </div>
          </section>

          <section className="rounded-xl border border-surface-300/50 bg-surface-50/30 p-6">
            <h2 className="mb-4 text-lg font-semibold text-slate-200">
              Profile Knowledge Sources
            </h2>
            <div className="space-y-6">
              {/* Resume */}
              <div>
                <label className="mb-1.5 block text-sm font-medium text-slate-400">
                  Resume PDF Upload
                </label>
                <div className="flex items-center gap-4">
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        const updated = await window.electronAPI.parsePdf();
                        if (updated) {
                          setProfile(updated);
                          showSaveMessage('Resume parsed and structured data merged successfully!');
                        }
                      } catch (err: any) {
                        showSaveMessage('Error parsing Resume: ' + err.message);
                      }
                    }}
                    className="px-4 py-2 text-xs font-semibold text-slate-300 bg-surface-100 hover:bg-surface-200 border border-surface-300 rounded-lg transition-all"
                  >
                    Select Resume PDF
                  </button>
                  <span className="text-xs text-slate-400">
                    {profile.fullResumeText ? `✓ Resume loaded (${profile.fullResumeText.length} characters)` : 'No resume uploaded'}
                  </span>
                </div>
                {profile.fullResumeText && (
                  <div className="mt-3">
                    <label className="mb-1.5 block text-xs font-medium text-slate-400">
                      Extracted Resume Text (Preview)
                    </label>
                    <textarea
                      value={profile.fullResumeText}
                      onChange={(e) => setProfile({ ...profile, fullResumeText: e.target.value })}
                      className="input-field h-24 text-xs font-mono"
                      placeholder="Extracted resume text..."
                    />
                  </div>
                )}
              </div>

              {/* LinkedIn */}
              <div className="border-t border-surface-300/30 pt-4">
                <label className="mb-1.5 block text-sm font-medium text-slate-400">
                  LinkedIn PDF Export
                </label>
                <div className="flex items-center gap-4">
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        const updated = await window.electronAPI.parseLinkedinPdf();
                        if (updated) {
                          setProfile(updated);
                          showSaveMessage('LinkedIn profile parsed and merged successfully!');
                        }
                      } catch (err: any) {
                        showSaveMessage('Error parsing LinkedIn: ' + err.message);
                      }
                    }}
                    className="px-4 py-2 text-xs font-semibold text-slate-300 bg-surface-100 hover:bg-surface-200 border border-surface-300 rounded-lg transition-all"
                  >
                    Select LinkedIn PDF
                  </button>
                  <span className="text-xs text-slate-400">
                    {profile.linkedinText ? `✓ LinkedIn loaded (${profile.linkedinText.length} characters)` : 'No LinkedIn profile uploaded'}
                  </span>
                </div>
                {profile.linkedinText && (
                  <div className="mt-3">
                    <label className="mb-1.5 block text-xs font-medium text-slate-400">
                      Extracted LinkedIn Text (Preview)
                    </label>
                    <textarea
                      value={profile.linkedinText}
                      onChange={(e) => setProfile({ ...profile, linkedinText: e.target.value })}
                      className="input-field h-24 text-xs font-mono"
                      placeholder="Extracted LinkedIn text..."
                    />
                  </div>
                )}
              </div>

              {/* GitHub Integration */}
              <div className="border-t border-surface-300/30 pt-4">
                <label className="mb-1.5 block text-sm font-medium text-slate-400">
                  GitHub Integration
                </label>
                <p className="text-xs text-slate-500 mb-2">
                  Sync repository info, tech stacks, and READMEs directly into your project portfolio context.
                </p>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={profile.githubUsername || ''}
                    onChange={(e) => setProfile({ ...profile, githubUsername: e.target.value })}
                    className="input-field max-w-xs"
                    placeholder="Enter GitHub Username (e.g. Artas123)"
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      if (!profile.githubUsername) {
                        showSaveMessage('Please enter a GitHub username first.');
                        return;
                      }
                      showSaveMessage('Syncing projects from GitHub... Please wait.');
                      try {
                        const res = await window.electronAPI.syncGithub(profile.githubUsername);
                        if (res.success) {
                          const updated = await window.electronAPI.getProfile();
                          setProfile(updated);
                          showSaveMessage('GitHub repositories synced & project profiles created!');
                        } else {
                          showSaveMessage('GitHub Sync failed: ' + res.error);
                        }
                      } catch (err: any) {
                        showSaveMessage('GitHub Sync failed: ' + err.message);
                      }
                    }}
                    className="px-4 py-2 text-xs font-semibold text-slate-300 bg-surface-100 hover:bg-surface-200 border border-surface-300 rounded-lg transition-all"
                  >
                    Sync Projects
                  </button>
                </div>
              </div>
            </div>
          </section>

          <section className="rounded-xl border border-surface-300/50 bg-surface-50/30 p-6">
            <h2 className="mb-4 text-lg font-semibold text-slate-200">
              Skills Matrix (Confidence Levels)
            </h2>
            <p className="text-xs text-slate-400 mb-4">
              Rate your confidence levels for each skill. The AI Interview Coach uses these values to avoid claiming expertise beyond your real capabilities.
            </p>
            <div className="space-y-4 max-h-60 overflow-y-auto pr-2">
              {profile.skills.map((skill) => {
                const matrixEntry = profile.skillsMatrix?.find((s) => s.skillName === skill) || { skillName: skill, confidence: 5 };
                return (
                  <div key={skill} className="flex items-center justify-between gap-4">
                    <span className="text-sm text-slate-300 font-medium w-1/3 truncate">{skill}</span>
                    <input
                      type="range"
                      min="1"
                      max="10"
                      value={matrixEntry.confidence}
                      onChange={(e) => {
                        const val = parseInt(e.target.value);
                        const currentMatrix = profile.skillsMatrix ? [...profile.skillsMatrix] : [];
                        const idx = currentMatrix.findIndex((s) => s.skillName === skill);
                        if (idx === -1) {
                          currentMatrix.push({ skillName: skill, confidence: val });
                        } else {
                          currentMatrix[idx].confidence = val;
                        }
                        setProfile({ ...profile, skillsMatrix: currentMatrix });
                      }}
                      className="w-1/2 accent-accent h-1.5 rounded-lg bg-surface-300 cursor-pointer"
                    />
                    <span className="text-xs font-semibold text-accent-light w-12 text-right">{matrixEntry.confidence} / 10</span>
                  </div>
                );
              })}
              {profile.skills.length === 0 && (
                <p className="text-xs text-slate-500 italic">Add skills in the Personal Information section above to see them in the confidence matrix.</p>
              )}
            </div>
          </section>

          <section className="rounded-xl border border-surface-300/50 bg-surface-50/30 p-6">
            <h2 className="mb-4 text-lg font-semibold text-slate-200">
              Career Goals
            </h2>
            <div className="space-y-4">
              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-400">
                  Short-Term Career Goals (e.g. Next 1-2 years)
                </label>
                <textarea
                  value={profile.careerGoals?.shortTerm || ''}
                  onChange={(e) => setProfile({
                    ...profile,
                    careerGoals: { ...profile.careerGoals!, shortTerm: e.target.value }
                  })}
                  className="input-field h-20 text-xs"
                  placeholder="e.g., Secure a junior software developer role focusing on Node.js and React, build strong fundamentals..."
                />
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-400">
                  Long-Term Career Goals (e.g. Next 5 years)
                </label>
                <textarea
                  value={profile.careerGoals?.longTerm || ''}
                  onChange={(e) => setProfile({
                    ...profile,
                    careerGoals: { ...profile.careerGoals!, longTerm: e.target.value }
                  })}
                  className="input-field h-20 text-xs"
                  placeholder="e.g., Transition into an AI engineering lead role, architecture of large scalable pipelines..."
                />
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-400">
                  Target Roles (comma-separated)
                </label>
                <input
                  type="text"
                  value={profile.careerGoals?.targetRoles?.join(', ') || ''}
                  onChange={(e) => setProfile({
                    ...profile,
                    careerGoals: {
                      ...profile.careerGoals!,
                      targetRoles: e.target.value.split(',').map((s) => s.trim()).filter(Boolean)
                    }
                  })}
                  className="input-field"
                  placeholder="Software Engineer, AI Engineer, Backend Developer..."
                />
              </div>
              <div>
                <label className="mb-1.5 block text-xs font-medium text-slate-400">
                  Preferred Technologies (comma-separated)
                </label>
                <input
                  type="text"
                  value={profile.careerGoals?.preferredTech?.join(', ') || ''}
                  onChange={(e) => setProfile({
                    ...profile,
                    careerGoals: {
                      ...profile.careerGoals!,
                      preferredTech: e.target.value.split(',').map((s) => s.trim()).filter(Boolean)
                    }
                  })}
                  className="input-field"
                  placeholder="FastAPI, React, TypeScript, Ollama..."
                />
              </div>
            </div>
          </section>

          <button
            onClick={handleSaveProfile}
            disabled={saving}
            className="btn-primary w-full disabled:opacity-50"
          >
            {saving ? 'Saving...' : 'Save Profile'}
          </button>
        </div>
      )}

      {/* ======== Advanced Tab ======== */}
      {activeTab === 'advanced' && (
        <div className="animate-fade-in space-y-6">
          <section className="rounded-xl border border-surface-300/50 bg-surface-50/30 p-6">
            <h2 className="mb-4 text-lg font-semibold text-slate-200">
              Speech-to-Text
            </h2>
            <div className="space-y-4">
              <div>
                <label className="mb-1.5 block text-sm font-medium text-slate-400">
                  Python Path
                </label>
                <input
                  type="text"
                  value={settings.pythonPath}
                  onChange={(e) =>
                    setSettings({ ...settings, pythonPath: e.target.value })
                  }
                  className="input-field"
                  placeholder="python"
                />
                <p className="mt-1 text-xs text-slate-600">
                  Path to Python executable for Faster-Whisper
                </p>
              </div>
              <div>
                <label className="mb-1.5 block text-sm font-medium text-slate-400">
                  Whisper Model
                </label>
                <select
                  value={settings.whisperModel}
                  onChange={(e) =>
                    setSettings({ ...settings, whisperModel: e.target.value })
                  }
                  className="input-field"
                >
                  <option value="tiny">Tiny (fastest, least accurate)</option>
                  <option value="base">Base (recommended)</option>
                  <option value="small">Small</option>
                  <option value="medium">Medium (slower, more accurate)</option>
                  <option value="large-v3">
                    Large v3 (slowest, most accurate)
                  </option>
                </select>
              </div>
            </div>
          </section>

          <section className="rounded-xl border border-surface-300/50 bg-surface-50/30 p-6">
            <h2 className="mb-4 text-lg font-semibold text-slate-200">
              Microphone
            </h2>
            <div>
              <label className="mb-1.5 block text-sm font-medium text-slate-400">
                Default Microphone
              </label>
              <select
                value={settings.microphoneId}
                onChange={(e) =>
                  setSettings({ ...settings, microphoneId: e.target.value })
                }
                className="input-field"
              >
                <option value="default">System Default</option>
              </select>
              <p className="mt-1 text-xs text-slate-600">
                Additional devices are shown during interview recording
              </p>
            </div>
          </section>

          <button
            onClick={handleSaveSettings}
            disabled={saving}
            className="btn-primary w-full disabled:opacity-50"
          >
            {saving ? 'Saving...' : 'Save Settings'}
          </button>
        </div>
      )}
    </div>
  );
}
