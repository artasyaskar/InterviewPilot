/**
 * InterviewPilot — InterviewPage (Teleprompter + Ctrl Shortcut)
 *
 * Flow:
 * 1. Interviewer Turn: VAD transcribes question → Groq generates answer
 * 2. Candidate Turn: Auto-activates when answer is ready.
 *    - Mic stays open but does NOT trigger AI.
 *    - Spoken text drives proportional auto-scroll in AI Coach panel.
 * 3. Press Ctrl key → instantly switches back to Interviewer Turn for next question.
 */

import React, { useCallback, useState, useEffect, useRef } from 'react';
import TranscriptPanel from '../components/TranscriptPanel';
import SuggestionsPanel from '../components/SuggestionsPanel';
import ControlBar from '../components/ControlBar';
import { useAudio } from '../hooks/useAudio';
import { useTranscription } from '../hooks/useTranscription';
import { useOllama } from '../hooks/useOllama';

export default function InterviewPage() {
  const transcription = useTranscription();
  const ollama = useOllama();
  const [currentQuestion, setCurrentQuestion] = useState('');
  const [aiConnected, setAiConnected] = useState(false);
  const [chatHistory, setChatHistory] = useState<{ role: 'user' | 'assistant'; content: string }[]>([]);
  const [activeQuestion, setActiveQuestion] = useState('');

  // Clear the question input box and save Q&A to history when AI finishes generating
  useEffect(() => {
    if (!ollama.isGenerating) {
      setCurrentQuestion('');
      
      if (ollama.suggestion && activeQuestion) {
        setChatHistory((prev) => [
          ...prev,
          { role: 'user', content: activeQuestion },
          { role: 'assistant', content: ollama.suggestion },
        ]);
        setActiveQuestion('');
      }
    }
  }, [ollama.isGenerating, ollama.suggestion, activeQuestion]);

  // ── Keyboard Shortcut (Space = Start/Stop Recording & Transcribe) ──────
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Avoid triggering when typing in inputs
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;

      if (e.code === 'Space') {
        e.preventDefault();
        console.log('[InterviewPage] Space pressed → toggle recording / transcribe');
        window.dispatchEvent(new CustomEvent('force-transcribe'));
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // ── VAD Segment Handler ────────────────────────────────────────────────
  const handleVoiceSegment = useCallback(
    (transcribedText: string) => {
      if (!transcribedText.trim()) return;

      // Interviewer speaking → question
      transcription.addVoiceQuestion(transcribedText);
      setCurrentQuestion(transcribedText);
      setActiveQuestion(transcribedText);

      if (!ollama.isGenerating) {
        const recentContext = transcription.transcript
          .slice(-4)
          .map((e) => e.text)
          .join(' ');
        ollama.generateSuggestion(transcribedText, recentContext, chatHistory);
      }
    },
    [transcription, ollama, chatHistory]
  );

  const audio = useAudio(handleVoiceSegment);

  // AI Health Check on mount
  useEffect(() => {
    ollama.checkHealth().then((status) => {
      setAiConnected(status.status === 'connected');
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Manual submit
  const handleSubmitQuestion = useCallback(() => {
    if (!currentQuestion.trim()) return;
    transcription.addManualEntry(currentQuestion, 'question');
    setActiveQuestion(currentQuestion);
    const recentContext = transcription.transcript
      .slice(-4)
      .map((e) => e.text)
      .join(' ');
    ollama.generateSuggestion(currentQuestion, recentContext, chatHistory);
  }, [currentQuestion, transcription, ollama, chatHistory]);

  return (
    <div className="flex h-full flex-col">
      {/* Header bar */}
      <div className="border-b border-surface-300/50 bg-surface/60 px-6 py-4 backdrop-blur-sm">
        <div className="flex items-center gap-4">
          <label className="shrink-0 text-xs font-medium uppercase tracking-wider text-slate-400">
            Question
          </label>
          <input
            id="question-input"
            type="text"
            value={currentQuestion}
            onChange={(e) => setCurrentQuestion(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleSubmitQuestion();
            }}
            placeholder={
              audio.isListening
                ? activeTurn === 'interviewer'
                  ? '🎙️ Listening for interviewer question...'
                  : '🗣️ Reading response — press Ctrl for next question'
                : 'Type a question or start listening'
            }
            className="input-field flex-1"
          />
          <button
            id="btn-ask-ai"
            onClick={handleSubmitQuestion}
            disabled={!currentQuestion.trim() || ollama.isGenerating || activeTurn === 'candidate'}
            className="btn-primary px-4 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-50"
          >
            Ask AI
          </button>
        </div>

        {/* Turn status + Ctrl hint */}
        <div className="mt-2 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="h-2.5 w-2.5 rounded-full bg-emerald-400 animate-pulse" />
            <span className="text-xs font-medium text-slate-200">
              Session Active — Press <kbd className="bg-surface-300/40 px-1.5 py-0.5 rounded text-slate-300 font-bold mx-0.5">Space</kbd> to start/stop recording your question
            </span>
          </div>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex flex-1 gap-4 overflow-hidden p-4">
        <div className="min-w-0 flex-1">
          <TranscriptPanel
            transcript={transcription.transcript}
            currentText={transcription.currentText}
            isProcessing={transcription.isProcessing}
          />
        </div>

        <div className="w-96 shrink-0 flex flex-col gap-4 overflow-y-auto pr-1">
          <SuggestionsPanel
            suggestion={ollama.suggestion}
            isGenerating={ollama.isGenerating}
            error={ollama.error}
            activeTurn="interviewer"
            onGenerate={handleSubmitQuestion}
          />

          {ollama.metrics && <DebugPanel metrics={ollama.metrics} />}
        </div>
      </div>

      {/* Control Bar */}
      <ControlBar
        vadState={audio.vadState}
        isListening={audio.isListening}
        isSpeaking={audio.isSpeaking}
        audioLevel={audio.audioLevel}
        duration={audio.duration}
        devices={audio.devices}
        selectedDevice={audio.selectedDevice}
        ollamaConnected={aiConnected}
        error={audio.error}
        isGenerating={ollama.isGenerating}
        onStartListening={audio.startListening}
        onStopListening={audio.stopListening}
        onDeviceChange={audio.selectDevice}
      />
    </div>
  );
}

function DebugPanel({ metrics }: { metrics: any }) {
  const [isOpen, setIsOpen] = useState(false);

  return (
    <div className="rounded-xl border border-surface-300/30 bg-surface-50/15 p-4 transition-all">
      <button
        onClick={() => setIsOpen(!isOpen)}
        className="flex w-full items-center justify-between text-xs font-semibold uppercase tracking-wider text-slate-400 hover:text-slate-200"
      >
        <span>Developer Metrics</span>
        <span className="text-slate-500">{isOpen ? '▲' : '▼'}</span>
      </button>

      {isOpen && (
        <div className="mt-3 space-y-2 text-[11px] font-mono text-slate-300 animate-fade-in border-t border-surface-300/10 pt-3">
          <div className="flex justify-between">
            <span>Cache Status:</span>
            <span className={metrics.cacheHit ? 'text-emerald-400 font-bold' : 'text-amber-400'}>
              {metrics.cacheHit ? 'HIT' : 'MISS'}
            </span>
          </div>
          <div className="flex justify-between">
            <span>Context Chunks:</span>
            <span>{metrics.retrievedChunksCount}</span>
          </div>
          <div className="flex justify-between">
            <span>Prompt Size:</span>
            <span>{metrics.promptSize} chars</span>
          </div>
          <div className="flex justify-between">
            <span>Retrieval Time:</span>
            <span>{metrics.retrievalTimeMs} ms</span>
          </div>
          <div className="flex justify-between">
            <span>Generation Time:</span>
            <span>{(metrics.generationTimeMs / 1000).toFixed(2)} s</span>
          </div>
          <div className="border-t border-surface-300/10 my-1 pt-1 flex justify-between font-bold text-accent-light text-xs">
            <span>Total Latency:</span>
            <span>{(metrics.totalTimeMs / 1000).toFixed(2)} s</span>
          </div>
        </div>
      )}
    </div>
  );
}
