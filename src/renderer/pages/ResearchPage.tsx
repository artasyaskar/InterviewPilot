/**
 * InterviewPilot — ResearchPage
 *
 * Capture research page for exploring Electron APIs:
 * - Content protection toggle with live status
 * - Display information (resolution, position, scale)
 * - Window count
 * - Available capture sources with thumbnails
 * - Electron API reference documentation
 */

import React, { useState, useEffect, useCallback } from 'react';
import CaptureStatusPanel from '../components/CaptureStatusPanel';
import type { CaptureStatus } from '../../shared/types';

export default function ResearchPage() {
  const [captureStatus, setCaptureStatus] = useState<CaptureStatus | null>(
    null
  );
  const [loading, setLoading] = useState(true);
  const [contentProtection, setContentProtection] = useState(false);

  const fetchStatus = useCallback(async () => {
    try {
      const status = await window.electronAPI.getCaptureStatus();
      setCaptureStatus(status);

      const settings = await window.electronAPI.getSettings();
      setContentProtection(settings.contentProtection);
    } catch (err) {
      console.error('Failed to get capture status:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchStatus();
  }, [fetchStatus]);

  const toggleContentProtection = async () => {
    const newValue = !contentProtection;
    try {
      await window.electronAPI.setContentProtection(newValue);
      setContentProtection(newValue);
    } catch (err) {
      console.error('Failed to toggle content protection:', err);
    }
  };

  return (
    <div className="animate-fade-in p-8">
      {/* Header */}
      <div className="mb-8">
        <h1 className="text-2xl font-bold text-slate-100">
          Capture Research
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Explore Electron's screen-capture and content-protection APIs for
          educational purposes
        </p>
      </div>

      {/* Status Grid — 4 summary cards */}
      <div className="mb-8 grid grid-cols-2 gap-4 lg:grid-cols-4">
        {/* Content Protection */}
        <div className="rounded-xl border border-surface-300/50 bg-surface-50/30 p-5 backdrop-blur">
          <div className="mb-3 flex items-center justify-between">
            <span className="text-xs font-medium uppercase tracking-wider text-slate-400">
              Content Protection
            </span>
            <button
              id="research-toggle-protection"
              onClick={toggleContentProtection}
              className={`relative h-5 w-9 rounded-full transition-colors ${
                contentProtection ? 'bg-accent' : 'bg-surface-400'
              }`}
            >
              <div
                className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${
                  contentProtection ? 'translate-x-4' : 'translate-x-0.5'
                }`}
              />
            </button>
          </div>
          <p
            className={`text-lg font-bold ${
              contentProtection ? 'text-emerald-400' : 'text-slate-500'
            }`}
          >
            {contentProtection ? 'Enabled' : 'Disabled'}
          </p>
          <p className="mt-1 text-xs text-slate-600">
            setContentProtection()
          </p>
        </div>

        {/* Display Count */}
        <div className="rounded-xl border border-surface-300/50 bg-surface-50/30 p-5 backdrop-blur">
          <span className="text-xs font-medium uppercase tracking-wider text-slate-400">
            Display Count
          </span>
          <p className="mt-3 text-2xl font-bold text-slate-100">
            {loading ? '...' : (captureStatus?.displayCount ?? 0)}
          </p>
          <p className="mt-1 text-xs text-slate-600">
            screen.getAllDisplays()
          </p>
        </div>

        {/* Window Count */}
        <div className="rounded-xl border border-surface-300/50 bg-surface-50/30 p-5 backdrop-blur">
          <span className="text-xs font-medium uppercase tracking-wider text-slate-400">
            Window Count
          </span>
          <p className="mt-3 text-2xl font-bold text-slate-100">
            {loading ? '...' : (captureStatus?.windowCount ?? 0)}
          </p>
          <p className="mt-1 text-xs text-slate-600">
            BrowserWindow.getAllWindows()
          </p>
        </div>

        {/* Capture Sources */}
        <div className="rounded-xl border border-surface-300/50 bg-surface-50/30 p-5 backdrop-blur">
          <span className="text-xs font-medium uppercase tracking-wider text-slate-400">
            Capture Sources
          </span>
          <p className="mt-3 text-2xl font-bold text-slate-100">
            {loading ? '...' : (captureStatus?.sources.length ?? 0)}
          </p>
          <p className="mt-1 text-xs text-slate-600">
            desktopCapturer.getSources()
          </p>
        </div>
      </div>

      {/* Display Information */}
      {captureStatus && captureStatus.displays.length > 0 && (
        <div className="mb-8">
          <h2 className="mb-4 text-lg font-semibold text-slate-200">
            Display Information
          </h2>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            {captureStatus.displays.map((display) => (
              <div
                key={display.id}
                className="rounded-xl border border-surface-300/50 bg-surface-50/30 p-5"
              >
                <div className="mb-3 flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-slate-200">
                    {display.label}
                  </h3>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                      display.internal
                        ? 'bg-accent/10 text-accent-light'
                        : 'bg-emerald-500/10 text-emerald-400'
                    }`}
                  >
                    {display.internal ? 'Internal' : 'External'}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div>
                    <span className="text-slate-500">Resolution: </span>
                    <span className="text-slate-300">
                      {display.bounds.width}×{display.bounds.height}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500">Position: </span>
                    <span className="text-slate-300">
                      ({display.bounds.x}, {display.bounds.y})
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500">Scale: </span>
                    <span className="text-slate-300">
                      {display.scaleFactor}x
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500">Rotation: </span>
                    <span className="text-slate-300">
                      {display.rotation}°
                    </span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Capture Sources */}
      <div className="mb-8">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-slate-200">
            Available Capture Sources
          </h2>
          <button
            id="btn-refresh-sources"
            onClick={() => {
              setLoading(true);
              fetchStatus();
            }}
            className="btn-secondary px-3 py-1.5 text-xs"
          >
            Refresh
          </button>
        </div>
        <CaptureStatusPanel
          sources={captureStatus?.sources ?? []}
          loading={loading}
        />
      </div>

      {/* Electron API Reference */}
      <div className="rounded-xl border border-surface-300/50 bg-surface-50/30 p-6">
        <h2 className="mb-4 text-lg font-semibold text-slate-200">
          Electron API Reference
        </h2>
        <div className="space-y-3 text-sm">
          <div className="flex items-start gap-3">
            <code className="shrink-0 rounded bg-surface-300/50 px-2 py-0.5 font-mono text-xs text-accent-light">
              setContentProtection(enable)
            </code>
            <p className="text-slate-400">
              Prevents window contents from being captured by other apps. On
              macOS, the NSWindow's sharingType is set to NSWindowSharingNone.
              On Windows, WDA_EXCLUDEFROMCAPTURE is used.
            </p>
          </div>
          <div className="flex items-start gap-3">
            <code className="shrink-0 rounded bg-surface-300/50 px-2 py-0.5 font-mono text-xs text-accent-light">
              desktopCapturer.getSources(opts)
            </code>
            <p className="text-slate-400">
              Returns available sources that can be used for capture with
              navigator.mediaDevices.getUserMedia. Sources can be screens or
              individual windows.
            </p>
          </div>
          <div className="flex items-start gap-3">
            <code className="shrink-0 rounded bg-surface-300/50 px-2 py-0.5 font-mono text-xs text-accent-light">
              screen.getAllDisplays()
            </code>
            <p className="text-slate-400">
              Returns an array of all available displays, including primary and
              external monitors with their bounds, scale factors, and rotation.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
