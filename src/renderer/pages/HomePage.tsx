/**
 * InterviewPilot — HomePage
 *
 * Dashboard page showing:
 * - Welcome header with gradient text
 * - Status cards (Ollama, Sessions, Profile)
 * - Quick action buttons
 * - Recent sessions list
 */

import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type {
  AudioLoopbackStatus,
  CompanionSessionInfo,
  MobileServerStatus,
  Profile,
  ScreenContextEnvelope,
  Session,
} from '../../shared/types';

interface HomePageProps {
  ollamaConnected: boolean;
}

export default function HomePage({ ollamaConnected }: HomePageProps) {
  const navigate = useNavigate();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [mobileStatus, setMobileStatus] = useState<MobileServerStatus | null>(null);
  const [sessionInfo, setSessionInfo] = useState<CompanionSessionInfo | null>(null);
  const [screenCtx, setScreenCtx] = useState<ScreenContextEnvelope | null>(null);
  const [loopbackStatus, setLoopbackStatus] = useState<AudioLoopbackStatus | null>(null);
  const [launchStatus, setLaunchStatus] = useState('');
  const [securityNotice, setSecurityNotice] = useState('');
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [refreshingScreen, setRefreshingScreen] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const loadData = async () => {
      try {
        const [p, s, m, si, sc, lb] = await Promise.all([
          window.electronAPI.getProfile(),
          window.electronAPI.listSessions(),
          window.electronAPI.getMobileStatus ? window.electronAPI.getMobileStatus() : null,
          window.electronAPI.getSessionInfo ? window.electronAPI.getSessionInfo() : null,
          window.electronAPI.getScreenContext ? window.electronAPI.getScreenContext() : null,
          window.electronAPI.getAudioLoopbackStatus
            ? window.electronAPI.getAudioLoopbackStatus()
            : null,
        ]);
        setProfile(p);
        setSessions(s);
        setMobileStatus(m);
        setSessionInfo(si);
        setScreenCtx(sc);
        setLoopbackStatus(lb);
      } catch (error) {
        console.error('Failed to load home data:', error);
      } finally {
        setLoading(false);
      }
    };
    loadData();

    const unsubScreen = window.electronAPI.onScreenContextUpdate?.((env) => {
      setScreenCtx(env);
    });
    return () => {
      unsubScreen?.();
    };
  }, []);

  const handleCopyUrl = (url: string) => {
    navigator.clipboard.writeText(url);
    setCopiedUrl(true);
    setTimeout(() => setCopiedUrl(false), 2000);
  };

  const handleLaunchOnPhone = async () => {
    setLaunchStatus('Launching on USB Android...');
    try {
      const res = await window.electronAPI.openOnAndroidPhone?.();
      if (res && res.launched > 0) {
        setLaunchStatus(`Opened on ${res.launched} USB phone(s)!`);
      } else {
        setLaunchStatus(res?.errors?.[0] || 'No USB Android ready.');
      }
    } catch (e: any) {
      setLaunchStatus(e?.message || 'Launch failed');
    }
    setTimeout(() => setLaunchStatus(''), 4000);
  };

  const handleRefreshScreen = async () => {
    setRefreshingScreen(true);
    try {
      const env = await window.electronAPI.refreshScreenContext?.(true);
      if (env) setScreenCtx(env);
    } finally {
      setRefreshingScreen(false);
    }
  };

  const handleRevokeSessions = async () => {
    const res = await window.electronAPI.revokeMobileSessions?.(true);
    const si = await window.electronAPI.getSessionInfo?.();
    if (si) setSessionInfo(si);
    setSecurityNotice(`Revoked ${res?.revoked ?? 0} mobile token(s).`);
    setTimeout(() => setSecurityNotice(''), 4000);
  };

  const handleRotatePin = async () => {
    const res = await window.electronAPI.rotatePairingPin?.();
    const si = await window.electronAPI.getSessionInfo?.();
    if (si) setSessionInfo(si);
    setSecurityNotice(
      res?.pairingPin ? `Rotated LAN PIN: ${res.pairingPin} (old tokens revoked)` : 'PIN rotated.'
    );
    setTimeout(() => setSecurityNotice(''), 5000);
  };

  const handleToggleLoopback = async () => {
    if (loopbackStatus?.active) {
      const st = await window.electronAPI.stopAudioLoopback?.();
      if (st) setLoopbackStatus(st);
    } else {
      const st = await window.electronAPI.startAudioLoopback?.();
      if (st) setLoopbackStatus(st);
    }
  };

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-accent border-t-transparent" />
      </div>
    );
  }

  const primaryMobileUrl =
    mobileStatus?.localUrls?.[0] || `http://localhost:${mobileStatus?.port || 3000}/#/companion`;

  return (
    <div className="animate-fade-in p-8">
      {/* Header */}
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="mb-1.5 flex items-center gap-2">
            <span className="rounded-full border border-indigo-500/40 bg-indigo-500/15 px-2.5 py-0.5 font-mono text-[10px] font-bold text-indigo-300">
              🖥️ DESKTOP HOST / DEV MODE
            </span>
            <span className="rounded-full border border-sky-500/30 bg-sky-500/10 px-2.5 py-0.5 font-mono text-[10px] text-sky-300">
              {sessionInfo?.ragMode === 'hybrid_bm25_minilm'
                ? `Hybrid BM25 + MiniLM (${sessionInfo.ragCoverage?.embedded || 0}/${sessionInfo.ragCoverage?.total || 0})`
                : sessionInfo?.ragMode === 'hybrid_bm25_ollama'
                ? 'Hybrid BM25 + Ollama'
                : 'BM25 Lexical RAG'}
            </span>
          </div>
          <h1 className="text-3xl font-bold text-gradient">
            Welcome to InterviewPilot
          </h1>
          <p className="mt-1 text-slate-400">
            Laptop-Side Intelligence + USB Mobile Companion Engine
          </p>
        </div>
      </div>

      {/* Mobile Companion & USB ADB Card */}
      <div className="mb-8 overflow-hidden rounded-2xl border border-emerald-500/30 bg-gradient-to-r from-emerald-950/40 via-surface-100/50 to-indigo-950/30 p-6 backdrop-blur shadow-xl">
        <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/20 px-2.5 py-0.5 text-xs font-semibold text-emerald-400 border border-emerald-500/30">
                <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
                COMPANION ACTIVE ({mobileStatus?.bindMode === 'lan_pin' ? 'LAN PIN' : 'USB LOCALHOST'})
              </span>
              <span className="text-xs text-slate-400 font-medium">
                {mobileStatus?.connectedClients || 0} client(s) · Session {sessionInfo?.sessionId || mobileStatus?.sessionId || '...'}
              </span>
            </div>
            <h3 className="text-xl font-bold text-slate-100">
              Laptop Understands Screen — Mobile Displays Everything
            </h3>
            <p className="text-sm text-slate-300 max-w-2xl">
              Connect your Android phone via USB cable (`adb reverse` auto-bound per device) and open:
            </p>
            {sessionInfo?.adbDevices && sessionInfo.adbDevices.length > 0 && (
              <div className="flex flex-wrap gap-2 pt-1">
                {sessionInfo.adbDevices.map((d) => (
                  <span
                    key={d.serial}
                    className={`rounded-md px-2 py-0.5 text-[11px] font-mono border ${
                      d.reverseBound
                        ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                        : 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                    }`}
                  >
                    📱 {d.model} ({d.serial.slice(0, 8)}): {d.reverseBound ? 'USB_OK' : d.state}
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
            <div className="flex items-center rounded-xl bg-black/60 border border-surface-300/40 px-3.5 py-2 font-mono text-xs text-emerald-300 shadow-inner">
              <span className="select-all">{primaryMobileUrl}</span>
            </div>
            <button
              onClick={() => handleCopyUrl(primaryMobileUrl)}
              className="btn-secondary whitespace-nowrap px-3.5 py-2 text-xs font-semibold"
            >
              {copiedUrl ? '✓ Copied!' : 'Copy'}
            </button>
            <button
              onClick={handleLaunchOnPhone}
              className="rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-emerald-500 whitespace-nowrap"
            >
              📱 Open on Phone
            </button>
          </div>
        </div>

        <div className="mt-4 pt-4 border-t border-emerald-500/10 flex flex-wrap items-center justify-between text-xs text-slate-400 gap-2">
          <span>
            {launchStatus ? (
              <strong className="text-emerald-300">{launchStatus}</strong>
            ) : (
              '💡 USB adb reverse opens http://localhost:3000 as a Secure Context with <1ms latency.'
            )}
          </span>
          <span className="font-mono bg-surface-300/20 px-2 py-0.5 rounded text-slate-300">
            Headless mode: npm run dev:stealth
          </span>
        </div>
      </div>

      {/* Status Cards */}
      <div className="mb-8 grid grid-cols-1 gap-4 md:grid-cols-3">
        {/* Active AI Provider Status */}
        <div className="group rounded-xl border border-surface-300/50 bg-surface-50/50 p-5 backdrop-blur transition-all hover:border-accent/30 hover:bg-surface-100/50">
          <div className="flex items-center gap-3">
            <div
              className={`h-3 w-3 rounded-full ${
                ollamaConnected
                  ? 'bg-emerald-400 shadow-lg shadow-emerald-400/30'
                  : 'bg-red-400 shadow-lg shadow-red-400/30'
              } animate-pulse-slow`}
            />
            <span className="text-sm font-medium text-slate-300">
              AI Engine ({(sessionInfo?.aiProvider || 'groq').toUpperCase()})
            </span>
          </div>
          <p
            className={`mt-2 text-lg font-semibold ${
              ollamaConnected ? 'text-emerald-400' : 'text-red-400'
            }`}
          >
            {ollamaConnected ? 'Connected' : 'Disconnected'}
          </p>
          <p className="mt-1 text-xs text-slate-500 font-mono truncate">
            {sessionInfo?.activeModel || 'Checking models...'}
          </p>
        </div>

        {/* Sessions Count */}
        <div className="group rounded-xl border border-surface-300/50 bg-surface-50/50 p-5 backdrop-blur transition-all hover:border-accent/30 hover:bg-surface-100/50">
          <div className="flex items-center gap-3">
            <svg
              className="h-5 w-5 text-accent-light"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={1.5}
                d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z"
              />
            </svg>
            <span className="text-sm font-medium text-slate-300">
              Practice Sessions
            </span>
          </div>
          <p className="mt-2 text-lg font-semibold text-slate-100">
            {sessions.length}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            Total sessions completed
          </p>
        </div>

        {/* Profile Status */}
        <div className="group rounded-xl border border-surface-300/50 bg-surface-50/50 p-5 backdrop-blur transition-all hover:border-accent/30 hover:bg-surface-100/50">
          <div className="flex items-center gap-3">
            <svg
              className="h-5 w-5 text-accent-light"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={1.5}
                d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z"
              />
            </svg>
            <span className="text-sm font-medium text-slate-300">
              Profile
            </span>
          </div>
          <p className="mt-2 text-lg font-semibold text-slate-100">
            {profile?.name || 'Not configured'}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            {profile?.skills?.length
              ? `${profile.skills.length} skills listed`
              : 'Set up in Settings'}
          </p>
        </div>
      </div>

      {/* Host Operations Grid: Live Screen, Security Controls, & WASAPI Loopback */}
      <div className="mb-8 grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* Live Screen Context Inspector */}
        <div className="rounded-xl border border-surface-300/50 bg-surface-50/50 p-5 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold text-slate-200">📸 Live Screen Context</span>
            <button
              onClick={() => void handleRefreshScreen()}
              disabled={refreshingScreen}
              className="rounded-lg bg-surface-200 px-2.5 py-1 text-xs font-semibold text-slate-200 hover:bg-surface-300 disabled:opacity-50"
            >
              {refreshingScreen ? 'Syncing...' : '🔄 Refresh'}
            </button>
          </div>
          <div className="flex items-start gap-3">
            <div className="h-16 w-28 shrink-0 overflow-hidden rounded border border-surface-300/40 bg-black">
              {screenCtx?.screenshot?.thumbnail_data_url ? (
                <img
                  src={screenCtx.screenshot.thumbnail_data_url}
                  alt="Desktop capture preview"
                  className="h-full w-full object-cover"
                />
              ) : (
                <div className="flex h-full items-center justify-center text-[10px] text-slate-500">
                  No Frame
                </div>
              )}
            </div>
            <div className="min-w-0 flex-1 space-y-1 text-xs">
              <p className="truncate font-semibold text-slate-200">
                {screenCtx?.active_window?.title || 'Waiting for capture...'}
              </p>
              <p className="font-mono text-[11px] text-slate-400">
                Seq #{screenCtx?.sequence_id ?? 0} · {screenCtx?.extraction_status || 'idle'}
              </p>
              {screenCtx?.warnings?.[0] && (
                <p className="text-[10px] text-amber-300 line-clamp-2">{screenCtx.warnings[0]}</p>
              )}
            </div>
          </div>
        </div>

        {/* Security & Token Controls */}
        <div className="rounded-xl border border-surface-300/50 bg-surface-50/50 p-5 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold text-slate-200">🔒 Companion Security</span>
            <span className="rounded bg-surface-200 px-2 py-0.5 font-mono text-[10px] text-slate-300">
              {sessionInfo?.activeTokensCount ?? 0} active token(s)
            </span>
          </div>
          <div className="text-xs text-slate-400 space-y-1">
            <div>
              Mode: <span className="font-mono text-slate-200">{sessionInfo?.bindMode || 'usb_localhost'}</span>
              {sessionInfo?.pairingPin && (
                <> · PIN: <span className="font-mono font-bold text-emerald-300">{sessionInfo.pairingPin}</span></>
              )}
            </div>
            {securityNotice && <div className="text-emerald-300 font-medium">{securityNotice}</div>}
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              onClick={() => void handleRotatePin()}
              className="rounded-lg border border-surface-300/50 bg-surface-200 px-2.5 py-1.5 text-xs font-semibold text-slate-200 hover:bg-surface-300"
            >
              🔄 Rotate PIN
            </button>
            <button
              onClick={() => void handleRevokeSessions()}
              className="rounded-lg border border-red-500/40 bg-red-500/15 px-2.5 py-1.5 text-xs font-semibold text-red-200 hover:bg-red-500/25"
            >
              🛑 Revoke Sessions
            </button>
          </div>
        </div>

        {/* Windows WASAPI Loopback Audio (Channel A) */}
        <div className="rounded-xl border border-surface-300/50 bg-surface-50/50 p-5 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold text-slate-200">🎧 Interviewer Audio (Channel A)</span>
            <span
              className={`rounded px-2 py-0.5 font-mono text-[10px] font-bold ${
                loopbackStatus?.active
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : 'bg-surface-200 text-slate-400'
              }`}
            >
              {loopbackStatus?.active ? 'CAPTURING' : 'IDLE'}
            </span>
          </div>
          <div className="text-xs text-slate-400 space-y-1">
            <p className="truncate font-mono text-[11px] text-slate-300">
              {loopbackStatus?.deviceName || 'Windows WASAPI Loopback'}
            </p>
            <p>
              Backend: <span className="font-mono">{loopbackStatus?.backend || 'ready'}</span> · Segments:{' '}
              {loopbackStatus?.segmentsCaptured ?? 0}
            </p>
          </div>
          <button
            onClick={() => void handleToggleLoopback()}
            className={`w-full rounded-lg py-1.5 text-xs font-bold ${
              loopbackStatus?.active
                ? 'bg-red-500/80 text-white hover:bg-red-500'
                : 'bg-sky-600/80 text-white hover:bg-sky-600'
            }`}
          >
            {loopbackStatus?.active ? '⏹ Stop WASAPI Loopback' : '🎧 Start WASAPI Loopback'}
          </button>
        </div>
      </div>

      {/* Quick Actions */}
      <div className="mb-8">
        <h2 className="mb-4 text-lg font-semibold text-slate-200">
          Quick Actions
        </h2>
        <div className="flex flex-wrap gap-4">
          <button
            id="btn-start-interview"
            onClick={() => navigate('/interview')}
            className="group relative overflow-hidden rounded-xl bg-gradient-to-r from-accent to-purple-500 px-8 py-4 font-semibold text-white shadow-lg shadow-accent/25 transition-all hover:scale-[1.02] hover:shadow-xl hover:shadow-accent/30 active:scale-[0.98]"
          >
            <span className="relative z-10 flex items-center gap-2">
              <svg
                className="h-5 w-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M12 18.75a6 6 0 006-6v-1.5m-6 7.5a6 6 0 01-6-6v-1.5m6 7.5v3.75m-3.75 0h7.5M12 15.75a3 3 0 01-3-3V4.5a3 3 0 116 0v8.25a3 3 0 01-3 3z"
                />
              </svg>
              Start Interview Practice
            </span>
            <div className="absolute inset-0 -translate-x-full bg-gradient-to-r from-transparent via-white/10 to-transparent transition-transform duration-700 group-hover:translate-x-full" />
          </button>

          <button
            onClick={() => navigate('/settings')}
            className="btn-secondary px-6 py-4"
          >
            <span className="flex items-center gap-2">
              <svg
                className="h-5 w-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={1.5}
                  d="M9.594 3.94c.09-.542.56-.94 1.11-.94h2.593c.55 0 1.02.398 1.11.94l.213 1.281c.063.374.313.686.645.87.074.04.147.083.22.127.324.196.72.257 1.075.124l1.217-.456a1.125 1.125 0 011.37.49l1.296 2.247a1.125 1.125 0 01-.26 1.431l-1.003.827c-.293.24-.438.613-.431.992a6.759 6.759 0 010 .255c-.007.378.138.75.43.99l1.005.828c.424.35.534.954.26 1.43l-1.298 2.247a1.125 1.125 0 01-1.369.491l-1.217-.456c-.355-.133-.75-.072-1.076.124a6.57 6.57 0 01-.22.128c-.331.183-.581.495-.644.869l-.213 1.28c-.09.543-.56.941-1.11.941h-2.594c-.55 0-1.02-.398-1.11-.94l-.213-1.281c-.062-.374-.312-.686-.644-.87a6.52 6.52 0 01-.22-.127c-.325-.196-.72-.257-1.076-.124l-1.217.456a1.125 1.125 0 01-1.369-.49l-1.297-2.247a1.125 1.125 0 01.26-1.431l1.004-.827c.292-.24.437-.613.43-.992a6.932 6.932 0 010-.255c.007-.378-.138-.75-.43-.99l-1.004-.828a1.125 1.125 0 01-.26-1.43l1.297-2.247a1.125 1.125 0 011.37-.491l1.216.456c.356.133.751.072 1.076-.124.072-.044.146-.087.22-.128.332-.183.582-.495.644-.869l.214-1.281z"
                />
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={1.5}
                  d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                />
              </svg>
              Configure Settings
            </span>
          </button>

          <button
            onClick={() => navigate('/research')}
            className="btn-secondary px-6 py-4"
          >
            <span className="flex items-center gap-2">
              <svg
                className="h-5 w-5"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={1.5}
                  d="M9 17.25v1.007a3 3 0 01-.879 2.122L7.5 21h9l-.621-.621A3 3 0 0115 18.257V17.25m6-12V15a2.25 2.25 0 01-2.25 2.25H5.25A2.25 2.25 0 013 15V5.25m18 0A2.25 2.25 0 0018.75 3H5.25A2.25 2.25 0 003 5.25m18 0V12a2.25 2.25 0 01-2.25 2.25H5.25A2.25 2.25 0 013 12V5.25"
                />
              </svg>
              Capture Research
            </span>
          </button>
        </div>
      </div>

      {/* Recent Sessions */}
      {sessions.length > 0 && (
        <div>
          <h2 className="mb-4 text-lg font-semibold text-slate-200">
            Recent Sessions
          </h2>
          <div className="space-y-3">
            {sessions.slice(0, 5).map((session) => (
              <div
                key={session.id}
                className="flex items-center justify-between rounded-xl border border-surface-300/50 bg-surface-50/50 p-4 transition-all hover:border-accent/20 hover:bg-surface-100/50"
              >
                <div>
                  <p className="text-sm font-medium text-slate-200">
                    Session {session.id.slice(0, 8)}
                  </p>
                  <p className="text-xs text-slate-500">
                    {new Date(session.startTime).toLocaleString()} ·{' '}
                    {session.transcript.length} entries
                  </p>
                </div>
                {session.duration && (
                  <span className="rounded-full bg-surface-200 px-3 py-1 text-xs text-slate-400">
                    {Math.round(session.duration / 60)}m
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
