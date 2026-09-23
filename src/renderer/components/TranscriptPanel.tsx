/**
 * InterviewPilot — TranscriptPanel Component
 *
 * Scrollable live transcript view with:
 * - Color-coded entries (question=amber, answer=indigo, system=gray)
 * - Timestamps and confidence scores
 * - Auto-scroll to latest entry
 * - Processing indicator
 */

import React, { useRef, useEffect } from 'react';
import type { TranscriptEntry } from '../../shared/types';

interface TranscriptPanelProps {
  transcript: TranscriptEntry[];
  currentText: string;
  isProcessing: boolean;
}

export default React.memo(function TranscriptPanel({
  transcript,
  currentText,
  isProcessing,
}: TranscriptPanelProps) {
  const scrollRef = useRef<HTMLDivElement>(null);

  // Auto-scroll to the latest entry
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [transcript, currentText]);

  // Rolling transcript window: render only the last 20 exchanges to optimize performance
  const rollingTranscript = transcript.slice(-20);

  return (
    <div className="flex h-full flex-col rounded-xl border border-surface-300/50 bg-surface-50/30 backdrop-blur">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-surface-300/50 px-4 py-3">
        <div className="flex items-center gap-2">
          <svg
            className="h-4 w-4 text-accent-light"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z"
            />
          </svg>
          <h3 className="text-sm font-semibold text-slate-200">
            Live Transcript {transcript.length > 20 && <span className="text-[10px] text-slate-400 font-normal">(Last 20 active)</span>}
          </h3>
        </div>
        {isProcessing && (
          <div className="flex items-center gap-1.5">
            <div className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400" />
            <span className="text-xs text-amber-400">Processing...</span>
          </div>
        )}
      </div>

      {/* Transcript Content */}
      <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto p-4">
        {rollingTranscript.length === 0 && !currentText ? (
          <div className="flex h-full items-center justify-center">
            <p className="text-center text-sm text-slate-500">
              Start recording to see the live transcript here.
            </p>
          </div>
        ) : (
          <>
            {rollingTranscript.map((entry) => (
              <div
                key={entry.id}
                className={`animate-slide-up rounded-lg p-3 transition-all ${
                  entry.type === 'question'
                    ? 'border-l-4 border-amber-400/80 bg-amber-400/[0.07] shadow-sm shadow-amber-950/20'
                    : entry.type === 'system'
                    ? 'border-l-4 border-slate-500/60 bg-slate-500/5'
                    : 'border-l-4 border-emerald-400/80 bg-emerald-400/[0.07] shadow-sm shadow-emerald-950/20'
                }`}
              >
                <div className="mb-1.5 flex items-center justify-between">
                  {entry.type === 'question' ? (
                    <span className="inline-flex items-center gap-1.5 rounded-md bg-amber-400/15 px-2 py-0.5 text-[11px] font-bold text-amber-300 border border-amber-400/30 tracking-wide uppercase">
                      <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                      🎙️ Interviewer
                    </span>
                  ) : entry.type === 'system' ? (
                    <span className="inline-flex items-center gap-1.5 rounded-md bg-slate-500/15 px-2 py-0.5 text-[11px] font-medium text-slate-400 border border-slate-500/30 tracking-wide uppercase">
                      ⚙️ System
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 rounded-md bg-emerald-400/15 px-2 py-0.5 text-[11px] font-bold text-emerald-300 border border-emerald-400/30 tracking-wide uppercase">
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                      🟢 You (Candidate)
                    </span>
                  )}
                  <span className="text-xs text-slate-500 font-mono">
                    {new Date(entry.timestamp).toLocaleTimeString()}
                  </span>
                </div>
                <p className={`text-sm leading-relaxed ${
                  entry.type === 'question'
                    ? 'font-medium text-amber-50/95'
                    : entry.type === 'system'
                    ? 'text-xs italic text-slate-400'
                    : 'text-slate-200'
                }`}>
                  {entry.text}
                </p>
                {entry.confidence !== undefined && (
                  <span className="mt-1 inline-block text-[10px] text-slate-500">
                    Confidence: {(Math.exp(entry.confidence) * 100).toFixed(0)}%
                  </span>
                )}
              </div>
            ))}

            {/* In-progress transcription */}
            {currentText && isProcessing && (
              <div className="animate-pulse rounded-lg border-l-2 border-accent/30 bg-accent/5 p-3">
                <p className="text-sm italic text-slate-400">{currentText}</p>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
});
