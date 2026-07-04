/**
 * InterviewPilot — StatusBar Component
 *
 * Bottom status bar showing:
 * - Ollama connection status with indicator dot
 * - Application version
 */

import React from 'react';

interface StatusBarProps {
  ollamaConnected: boolean;
}

export default function StatusBar({ ollamaConnected }: StatusBarProps) {
  return (
    <div className="flex items-center justify-between border-t border-surface-300/50 bg-surface/60 px-4 py-1.5 text-xs backdrop-blur-sm">
      <div className="flex items-center gap-4">
        <div className="flex items-center gap-1.5">
          <div
            className={`status-dot ${
              ollamaConnected
                ? 'status-dot-connected'
                : 'status-dot-disconnected'
            }`}
          />
          <span className="text-slate-500">
            Ollama: {ollamaConnected ? 'Connected' : 'Disconnected'}
          </span>
        </div>
      </div>

      <div className="flex items-center gap-4 text-slate-600">
        <span>InterviewPilot v1.0.0</span>
      </div>
    </div>
  );
}
