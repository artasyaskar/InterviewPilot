/**
 * InterviewPilot — ControlBar Component (VAD Mode)
 *
 * Bottom control strip for the Interview page with full VAD state display:
 * - Single "Start Listening / Stop" button
 * - Three-state indicator: Listening → Hearing Question → Generating Answer
 * - Pulsing animations for each state
 * - Microphone device selector
 * - Audio level meter
 * - AI connection status
 */

import React from 'react';
import type { VadState } from '../hooks/useAudio';

interface ControlBarProps {
  vadState: VadState;
  isListening: boolean;
  isSpeaking: boolean;
  audioLevel: number;
  duration: number;
  devices: MediaDeviceInfo[];
  selectedDevice: string;
  ollamaConnected: boolean;
  error: string | null;
  isGenerating: boolean;
  onStartListening: () => void;
  onStopListening: () => void;
  onDeviceChange: (deviceId: string) => void;
}

export default function ControlBar({
  vadState,
  isListening,
  isSpeaking,
  audioLevel,
  devices,
  selectedDevice,
  ollamaConnected,
  error,
  isGenerating,
  onStartListening,
  onStopListening,
  onDeviceChange,
}: ControlBarProps) {
  // ── Status label + colors based on VAD state ──────────────────────────
  const stateConfig = {
    idle: {
      label: 'Ready to Listen',
      color: 'text-slate-500',
      dot: 'bg-slate-600',
      pulse: false,
    },
    listening: {
      label: 'Listening for question...',
      color: 'text-emerald-400',
      dot: 'bg-emerald-400',
      pulse: true,
    },
    speaking: {
      label: '🔴 Hearing question...',
      color: 'text-amber-300',
      dot: 'bg-amber-400',
      pulse: true,
    },
    processing: {
      label: isGenerating ? '⚡ Generating answer...' : '📝 Transcribing...',
      color: 'text-purple-400',
      dot: 'bg-purple-400',
      pulse: true,
    },
  }[vadState];

  return (
    <div className="border-t border-surface-300/50 bg-surface-50/50 backdrop-blur-lg">
      {/* Error Banner */}
      {error && (
        <div className="border-b border-red-500/20 bg-red-500/5 px-4 py-2">
          <p className="text-xs text-red-300">{error}</p>
        </div>
      )}

      <div className="flex items-center justify-between px-6 py-4">
        {/* Left: Device Selector + AI Status */}
        <div className="flex items-center gap-4">
          <select
            value={selectedDevice}
            onChange={(e) => onDeviceChange(e.target.value)}
            disabled={isListening}
            className="rounded-lg border border-surface-300 bg-surface-200 px-3 py-1.5 text-xs text-slate-300 transition-colors focus:border-accent/50 focus:outline-none disabled:opacity-50"
          >
            <option value="default">Default Microphone</option>
            {devices.map((device) => (
              <option key={device.deviceId} value={device.deviceId}>
                {device.label || `Microphone ${device.deviceId.slice(0, 8)}`}
              </option>
            ))}
          </select>

          {/* AI Connection dot */}
          <div className="flex items-center gap-1.5" title="AI Status">
            <div
              className={`h-2 w-2 rounded-full ${
                ollamaConnected ? 'bg-emerald-400' : 'bg-red-500'
              }`}
            />
            <span className="text-xs text-slate-500">
              {ollamaConnected ? 'AI Ready' : 'AI Offline'}
            </span>
          </div>
        </div>

        {/* Center: VAD State + Main Button */}
        <div className="flex flex-col items-center gap-2">
          {/* State Label */}
          <div className="flex items-center gap-2 min-h-[18px]">
            {isListening && (
              <div
                className={`h-2 w-2 rounded-full ${stateConfig.dot} ${
                  stateConfig.pulse ? 'animate-pulse' : ''
                }`}
              />
            )}
            <span className={`text-xs font-medium ${stateConfig.color}`}>
              {stateConfig.label}
            </span>
          </div>

          {/* Main Button */}
          <button
            id="btn-listen-toggle"
            onClick={isListening ? onStopListening : onStartListening}
            className={`group relative flex items-center gap-3 rounded-full px-8 py-3 font-semibold text-sm transition-all duration-200 ${
              isListening
                ? 'bg-red-500/90 text-white shadow-lg shadow-red-500/30 hover:bg-red-600'
                : 'bg-gradient-to-r from-accent to-purple-500 text-white shadow-lg shadow-accent/25 hover:scale-105 hover:shadow-xl hover:shadow-accent/35'
            } active:scale-95`}
          >
            {/* Mic icon */}
            {!isListening ? (
              <>
                <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round"
                    d="M12 18.75a6 6 0 006-6v-1.5m-6 7.5a6 6 0 01-6-6v-1.5m6 7.5v3.75m-3.75 0h7.5M12 15.75a3 3 0 01-3-3V4.5a3 3 0 116 0v8.25a3 3 0 01-3 3z"
                  />
                </svg>
                Start Listening
              </>
            ) : (
              <>
                <div className="h-4 w-4 rounded-sm bg-white" />
                Stop
              </>
            )}

            {/* Outer pulse ring while listening */}
            {isListening && (
              <span className="absolute inset-0 rounded-full animate-ping bg-red-500 opacity-10 pointer-events-none" />
            )}
          </button>

          {/* Speech waveform bars — animated when speaking */}
          {isSpeaking && (
            <div className="flex items-end gap-[3px] h-5 mt-0.5">
              {[1, 2, 3, 4, 5, 4, 3].map((h, i) => (
                <div
                  key={i}
                  className="w-1 rounded-full bg-amber-400"
                  style={{
                    height: `${h * 3 + Math.random() * 6}px`,
                    animationDelay: `${i * 80}ms`,
                    animation: 'vadBar 0.5s ease-in-out infinite alternate',
                  }}
                />
              ))}
            </div>
          )}
        </div>

        {/* Right: Audio Level Meter */}
        <div className="flex w-48 items-center gap-3">
          <span className="text-xs text-slate-500">Level</span>
          <div className="h-2 flex-1 overflow-hidden rounded-full bg-surface-300/50">
            <div
              className={`h-full rounded-full transition-all duration-75 ${
                isSpeaking
                  ? 'bg-gradient-to-r from-amber-400 to-red-400'
                  : 'bg-gradient-to-r from-emerald-500 via-amber-400 to-red-500'
              }`}
              style={{ width: `${Math.max(2, audioLevel * 100)}%` }}
            />
          </div>
        </div>
      </div>

      {/* Inline CSS for waveform animation */}
      <style>{`
        @keyframes vadBar {
          from { transform: scaleY(0.4); }
          to   { transform: scaleY(1.1); }
        }
      `}</style>
    </div>
  );
}
