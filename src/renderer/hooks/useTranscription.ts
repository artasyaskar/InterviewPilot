/**
 * InterviewPilot — useTranscription Hook
 *
 * Manages the live transcript state:
 * - Listens for transcription:update events from main process
 * - Accumulates transcript entries with timestamps
 * - Voice segments are typed as 'question' (recruiter speaking)
 * - Supports manual question/system entries
 * - Tracks processing state and errors
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import type { TranscriptionResult, TranscriptEntry } from '../../shared/types';

interface UseTranscriptionReturn {
  transcript: TranscriptEntry[];
  currentText: string;
  isProcessing: boolean;
  error: string | null;
  clearTranscript: () => void;
  addManualEntry: (text: string, type: TranscriptEntry['type']) => void;
  addVoiceQuestion: (text: string) => void;
  addVoiceAnswer: (text: string) => void;
}

export function useTranscription(): UseTranscriptionReturn {
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);
  const [currentText, setCurrentText] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const entryCountRef = useRef(0);

  useEffect(() => {
    // Subscribe to transcription updates from the main process (legacy chunked flow)
    const unsubUpdate = window.electronAPI.onTranscriptionUpdate(
      (result: any) => {
        setIsProcessing(false);
        setError(null);

        const text = (result?.text || (typeof result === 'string' ? result : '')).trim();
        if (text) {
          const entryType = (result?.type as TranscriptEntry['type']) || 'question';
          // Only update currentText if this is an interviewer question
          if (entryType === 'question') {
            setCurrentText(text);
          }

          const segments = Array.isArray(result?.segments) ? result.segments : [];
          const avgConfidence =
            segments.length > 0
              ? segments.reduce((sum: number, s: any) => sum + (s.confidence || 0), 0) / segments.length
              : undefined;

          const entry: TranscriptEntry = {
            id: result?.id || `entry_${Date.now()}_${entryCountRef.current++}`,
            type: entryType,
            text: text,
            timestamp: result?.timestamp || new Date().toISOString(),
            confidence: avgConfidence,
          };

          setTranscript((prev) => {
            // Avoid duplicate identical consecutive entries
            if (prev.length > 0 && prev[prev.length - 1].text === text) {
              return prev;
            }
            return [...prev, entry];
          });
        }
      }
    );

    const unsubError = window.electronAPI.onTranscriptionError(
      (errorMsg: string) => {
        setIsProcessing(false);
        setError(errorMsg);
      }
    );

    return () => {
      unsubUpdate();
      unsubError();
    };
  }, []);

  /** Add a voice-detected question directly (from VAD pipeline) */
  const addVoiceQuestion = useCallback((text: string) => {
    setCurrentText(text);
    const entry: TranscriptEntry = {
      id: `voice_q_${Date.now()}_${entryCountRef.current++}`,
      type: 'question',
      text: text.trim(),
      timestamp: new Date().toISOString(),
    };
    setTranscript((prev) => [...prev, entry]);
  }, []);

  /** Add a voice-detected candidate answer directly */
  const addVoiceAnswer = useCallback((text: string) => {
    const entry: TranscriptEntry = {
      id: `voice_ans_${Date.now()}_${entryCountRef.current++}`,
      type: 'answer',
      text: text.trim(),
      timestamp: new Date().toISOString(),
    };
    setTranscript((prev) => [...prev, entry]);
  }, []);

  /** Clear all transcript entries and reset state */
  const clearTranscript = useCallback(() => {
    setTranscript([]);
    setCurrentText('');
    setError(null);
    entryCountRef.current = 0;
  }, []);

  /** Manually add a question or system message to the transcript */
  const addManualEntry = useCallback(
    (text: string, type: TranscriptEntry['type']) => {
      const entry: TranscriptEntry = {
        id: `manual_${Date.now()}_${entryCountRef.current++}`,
        type,
        text,
        timestamp: new Date().toISOString(),
      };
      setTranscript((prev) => [...prev, entry]);
    },
    []
  );

  return {
    transcript,
    currentText,
    isProcessing,
    error,
    clearTranscript,
    addManualEntry,
    addVoiceQuestion,
    addVoiceAnswer,
  };
}
