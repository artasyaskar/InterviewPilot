/**
 * InterviewPilot — CaptureStatusPanel Component
 *
 * Grid of capture source cards with:
 * - Thumbnail previews
 * - Source type badges (Screen vs Window)
 * - App icons when available
 * - Source ID display
 * - Skeleton loading state
 */

import React from 'react';
import type { CaptureSource } from '../../shared/types';

interface CaptureStatusPanelProps {
  sources: CaptureSource[];
  loading: boolean;
}

export default function CaptureStatusPanel({
  sources,
  loading,
}: CaptureStatusPanelProps) {
  if (loading) {
    return (
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-3">
        {Array.from({ length: 6 }).map((_, i) => (
          <div
            key={i}
            className="animate-pulse rounded-xl border border-surface-300/50 bg-surface-50/30 p-4"
          >
            <div className="aspect-video w-full rounded-lg bg-surface-300/30" />
            <div className="mt-3 h-3 w-2/3 rounded bg-surface-300/30" />
          </div>
        ))}
      </div>
    );
  }

  if (sources.length === 0) {
    return (
      <div className="flex items-center justify-center rounded-xl border border-surface-300/50 bg-surface-50/30 p-12">
        <p className="text-sm text-slate-500">
          No capture sources available
        </p>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-2 gap-4 lg:grid-cols-3">
      {sources.map((source) => (
        <div
          key={source.id}
          className="group overflow-hidden rounded-xl border border-surface-300/50 bg-surface-50/30 transition-all hover:border-accent/30 hover:shadow-lg hover:shadow-accent/5"
        >
          {/* Thumbnail */}
          <div className="relative aspect-video w-full overflow-hidden bg-surface-300/20">
            {source.thumbnailDataUrl ? (
              <img
                src={source.thumbnailDataUrl}
                alt={source.name}
                className="h-full w-full object-cover transition-transform group-hover:scale-105"
              />
            ) : (
              <div className="flex h-full items-center justify-center">
                <svg
                  className="h-8 w-8 text-surface-400"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={1}
                    d="M2.25 15.75l5.159-5.159a2.25 2.25 0 013.182 0l5.159 5.159m-1.5-1.5l1.409-1.409a2.25 2.25 0 013.182 0l2.909 2.909M3.75 21h16.5a1.5 1.5 0 001.5-1.5V5.25a1.5 1.5 0 00-1.5-1.5H3.75a1.5 1.5 0 00-1.5 1.5v14.25a1.5 1.5 0 001.5 1.5z"
                  />
                </svg>
              </div>
            )}

            {/* Source type badge */}
            <div className="absolute right-2 top-2">
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-medium backdrop-blur-sm ${
                  source.id.startsWith('screen')
                    ? 'bg-emerald-500/20 text-emerald-300'
                    : 'bg-accent/20 text-accent-light'
                }`}
              >
                {source.id.startsWith('screen') ? 'Screen' : 'Window'}
              </span>
            </div>
          </div>

          {/* Info */}
          <div className="p-3">
            <div className="flex items-center gap-2">
              {source.appIconDataUrl && (
                <img
                  src={source.appIconDataUrl}
                  alt=""
                  className="h-4 w-4"
                />
              )}
              <p
                className="truncate text-xs font-medium text-slate-300"
                title={source.name}
              >
                {source.name}
              </p>
            </div>
            <p className="mt-1 font-mono text-[10px] text-slate-600">
              ID: {source.id}
            </p>
          </div>
        </div>
      ))}
    </div>
  );
}
