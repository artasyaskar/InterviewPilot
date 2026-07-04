/**
 * InterviewPilot — SuggestionsPanel Component (Teleprompter Mode)
 *
 * AI coaching panel with smooth auto-scrolling teleprompter:
 * - Displays AI suggestion as continuous readable text
 * - Auto-scrolls proportionally based on how much the candidate has spoken
 * - No sentence highlighting or pauses — just smooth continuous scroll
 */

import React, { useEffect, useRef, useMemo } from 'react';

interface SuggestionsPanelProps {
  suggestion: string;
  isGenerating: boolean;
  error: string | null;
  spokenText?: string;
  activeTurn?: 'interviewer' | 'candidate';
  onGenerate?: () => void;
}

export default function SuggestionsPanel({
  suggestion,
  isGenerating,
  error,
  spokenText = '',
  activeTurn = 'interviewer',
  onGenerate,
}: SuggestionsPanelProps) {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  const copyToClipboard = () => {
    if (suggestion) {
      navigator.clipboard.writeText(suggestion);
    }
  };

  // Calculate scroll progress based on spoken word count vs total suggestion word count
  const scrollProgress = useMemo(() => {
    if (!suggestion || !spokenText || activeTurn !== 'candidate') return 0;
    const totalWords = suggestion.split(/\s+/).length;
    const spokenWords = spokenText.split(/\s+/).filter(Boolean).length;
    if (totalWords === 0) return 0;
    
    // Apply a 1.3x multiplier to make the scroll progress slightly faster than the reading pace.
    // We also add a small fixed buffer (+3 words) to jump ahead initially.
    const acceleratedWords = (spokenWords * 1.3) + 3;
    
    return Math.min(1, acceleratedWords / totalWords);
  }, [suggestion, spokenText, activeTurn]);

  // Smooth auto-scroll proportional to speaking progress
  useEffect(() => {
    if (!scrollContainerRef.current || !contentRef.current) return;
    if (activeTurn !== 'candidate' || !suggestion) return;

    const container = scrollContainerRef.current;
    const contentHeight = contentRef.current.scrollHeight;
    const viewportHeight = container.clientHeight;
    const maxScroll = Math.max(0, contentHeight - viewportHeight);

    const targetScroll = scrollProgress * maxScroll;
    container.scrollTo({
      top: targetScroll,
      behavior: 'smooth',
    });
  }, [scrollProgress, activeTurn, suggestion]);

  return (
    <div className="flex h-full flex-col rounded-xl border border-surface-300/50 bg-surface-50/30 backdrop-blur">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-surface-300/50 px-4 py-3">
        <div className="flex items-center gap-2">
          <svg className="h-4 w-4 text-purple-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
              d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z"
            />
          </svg>
          <h3 className="text-sm font-semibold text-slate-200">AI Coach</h3>

          {suggestion && activeTurn === 'candidate' && (
            <span className="ml-2 rounded-full px-2 py-0.5 text-[10px] font-medium bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 animate-pulse">
              📖 Teleprompter Active
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {suggestion && (
            <button
              onClick={copyToClipboard}
              className="rounded-md p-1.5 text-slate-500 transition-colors hover:bg-surface-200 hover:text-slate-300"
              title="Copy to clipboard"
            >
              <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
                  d="M15.666 3.888A2.25 2.25 0 0013.5 2.25h-3c-1.03 0-1.9.693-2.166 1.638m7.332 0c.055.194.084.4.084.612v0a.75.75 0 01-.75.75H9a.75.75 0 01-.75-.75v0c0-.212.03-.418.084-.612m7.332 0c.646.049 1.288.11 1.927.184 1.1.128 1.907 1.077 1.907 2.185V19.5a2.25 2.25 0 01-2.25 2.25H6.75A2.25 2.25 0 014.5 19.5V6.257c0-1.108.806-2.057 1.907-2.185a48.208 48.208 0 011.927-.184"
                />
              </svg>
            </button>
          )}
          {onGenerate && (
            <button
              onClick={onGenerate}
              disabled={isGenerating}
              className="rounded-md px-2.5 py-1 text-xs font-medium text-accent-light transition-colors hover:bg-accent/10 disabled:opacity-50"
            >
              Generate
            </button>
          )}
        </div>
      </div>

      {/* Content */}
      <div ref={scrollContainerRef} className="flex-1 overflow-y-auto p-4 scroll-smooth">
        {error ? (
          <div className="rounded-lg border border-red-500/20 bg-red-500/5 p-4">
            <div className="flex items-start gap-2">
              <svg className="mt-0.5 h-4 w-4 shrink-0 text-red-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
              </svg>
              <p className="text-sm text-red-300">{error}</p>
            </div>
          </div>
        ) : isGenerating && !suggestion ? (
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <div className="h-4 w-4 animate-spin rounded-full border-2 border-accent/30 border-t-accent-light" />
              <span className="text-sm text-slate-400">Generating suggestions...</span>
            </div>
            <div className="space-y-2">
              <div className="h-3 w-3/4 animate-pulse rounded bg-surface-300/30" />
              <div className="h-3 w-full animate-pulse rounded bg-surface-300/30" />
              <div className="h-3 w-5/6 animate-pulse rounded bg-surface-300/30" />
            </div>
          </div>
        ) : suggestion ? (
          <div ref={contentRef} className="animate-fade-in">
            <div className={`whitespace-pre-wrap leading-relaxed ${
              activeTurn === 'candidate' ? 'text-base text-slate-200' : 'text-sm text-slate-300'
            }`}>
              {suggestion}
              {isGenerating && (
                <span className="inline-block h-3 w-1.5 animate-pulse bg-purple-400 ml-1 align-middle" />
              )}
            </div>
          </div>
        ) : (
          <div className="flex h-full items-center justify-center">
            <div className="text-center">
              <svg className="mx-auto h-10 w-10 text-surface-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1}
                  d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z"
                />
              </svg>
              <p className="mt-3 text-sm text-slate-500">AI suggestions will appear here during your interview practice.</p>
              <p className="mt-1 text-xs text-slate-600">Type a question above and click "Ask AI" to get started.</p>
            </div>
          </div>
        )}
      </div>

      {/* Scroll progress bar at bottom */}
      {activeTurn === 'candidate' && suggestion && (
        <div className="h-1 bg-surface-300/20">
          <div
            className="h-full bg-gradient-to-r from-emerald-500 to-accent transition-all duration-500 ease-out"
            style={{ width: `${scrollProgress * 100}%` }}
          />
        </div>
      )}
    </div>
  );
}
