/**
 * InterviewPilot — Root Application Component
 *
 * Provides:
 * - HashRouter (required for Electron's file:// protocol)
 * - Sidebar + main content layout
 * - Global state: settings, Ollama connection status
 * - Periodic Ollama health polling
 */

import React, { useState, useEffect } from 'react';
import { HashRouter, Routes, Route, Navigate } from 'react-router-dom';
import Sidebar from './components/Sidebar';
import StatusBar from './components/StatusBar';
import HomePage from './pages/HomePage';
import InterviewPage from './pages/InterviewPage';
import SettingsPage from './pages/SettingsPage';
import ResearchPage from './pages/ResearchPage';
import ProjectsPage from './pages/ProjectsPage';
import StarStoriesPage from './pages/StarStoriesPage';
import TargetJobPage from './pages/TargetJobPage';
import type { Settings } from '../shared/types';

export default function App() {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => typeof window !== 'undefined' && window.innerWidth < 768);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [ollamaConnected, setOllamaConnected] = useState(false);

  // Load settings on mount
  useEffect(() => {
    const loadSettings = async () => {
      try {
        const s = await window.electronAPI.getSettings();
        setSettings(s);
      } catch (error) {
        console.error('Failed to load settings:', error);
      }
    };
    loadSettings();
  }, []);

  // Periodic Ollama health check (every 15 seconds)
  useEffect(() => {
    const checkHealth = async () => {
      try {
        const status = await window.electronAPI.checkOllamaHealth();
        setOllamaConnected(status.status === 'connected');
      } catch {
        setOllamaConnected(false);
      }
    };

    checkHealth();
    const interval = setInterval(checkHealth, 15000);
    return () => clearInterval(interval);
  }, []);

  return (
    <HashRouter>
      <div className="flex h-screen w-screen overflow-hidden bg-[#0a0a12]">
        {/* Sidebar Navigation */}
        <Sidebar
          collapsed={sidebarCollapsed}
          onToggle={() => setSidebarCollapsed(!sidebarCollapsed)}
        />

        {/* Main Content Area */}
        <div className="flex flex-1 flex-col overflow-hidden">
          <main className="flex-1 overflow-auto">
            <Routes>
              <Route
                path="/"
                element={<HomePage ollamaConnected={ollamaConnected} />}
              />
              <Route path="/interview" element={<InterviewPage />} />
              <Route
                path="/settings"
                element={
                  <SettingsPage
                    settings={settings}
                    onSettingsChange={setSettings}
                  />
                }
              />
              <Route path="/projects" element={<ProjectsPage />} />
              <Route path="/star-stories" element={<StarStoriesPage />} />
              <Route path="/research" element={<ResearchPage />} />
              <Route path="/target-job" element={<TargetJobPage />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </main>

          {/* Global Status Bar */}
          <StatusBar ollamaConnected={ollamaConnected} />
        </div>
      </div>
    </HashRouter>
  );
}
