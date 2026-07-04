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
      (result: TranscriptionResult) => {
        setIsProcessing(false);
        setError(null);

        if (result.text.trim()) {
          setCurrentText(result.text);

          const avgConfidence =
            result.segments.length > 0
              ? result.segments.reduce((sum, s) => sum + s.confidence, 0) /
                result.segments.length
              : undefined;

          const entry: TranscriptEntry = {
            id: `entry_${Date.now()}_${entryCountRef.current++}`,
            type: 'question', // Voice = recruiter's question
            text: result.text.trim(),
            timestamp: new Date().toISOString(),
            confidence: avgConfidence,
          };

          setTranscript((prev) => [...prev, entry]);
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
      id: `voice_${Date.now()}_${entryCountRef.current++}`,
      type: 'question',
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
  };
}
