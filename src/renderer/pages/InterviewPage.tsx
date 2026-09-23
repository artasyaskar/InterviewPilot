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
import type { CodingSolution } from '../../shared/types';
import { classifyUtterance } from '../../shared/speechClassifier';

export default function InterviewPage() {
  const transcription = useTranscription();
  const ollama = useOllama();
  const [currentQuestion, setCurrentQuestion] = useState('');
  const [aiConnected, setAiConnected] = useState(false);
  const [chatHistory, setChatHistory] = useState<{ role: 'user' | 'assistant'; content: string }[]>([]);
  const [activeQuestion, setActiveQuestion] = useState('');

  // Live Screen Coding Solver States
  const [selectedLanguage, setSelectedLanguage] = useState('python');
  const [isSolvingScreen, setIsSolvingScreen] = useState(false);
  const [codingSolution, setCodingSolution] = useState<CodingSolution | null>(null);
  const [showCodingModal, setShowCodingModal] = useState(false);
  const [streamingCode, setStreamingCode] = useState('');

  // Sync latest transcribed question to input bar
  useEffect(() => {
    if (transcription.currentText) {
      setCurrentQuestion(transcription.currentText);
      setActiveQuestion(transcription.currentText);
    }
  }, [transcription.currentText]);

  // Save Q&A to history when AI finishes generating
  useEffect(() => {
    if (!ollama.isGenerating && ollama.suggestion && activeQuestion) {
      setChatHistory((prev) => {
        // Prevent duplicate consecutive entries
        if (prev.length >= 2 && prev[prev.length - 1].content === ollama.suggestion) {
          return prev;
        }
        return [
          ...prev,
          { role: 'user', content: activeQuestion },
          { role: 'assistant', content: ollama.suggestion },
        ];
      });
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

  const isCandidateTurn = Boolean(ollama.suggestion && ollama.suggestion.trim().length > 10 && !ollama.isGenerating);

  const lastGenerationTimeRef = useRef<number>(0);

  // ── VAD Segment Handler ────────────────────────────────────────────────
  const handleVoiceSegment = useCallback(
    (transcribedText: string) => {
      const clean = transcribedText.trim();
      if (!clean) return;

      // 1. Strip punctuation-only snippets
      const alphanumeric = clean.replace(/[^a-zA-Z0-9]/g, '');
      if (alphanumeric.length === 0) return;

      // 2. Filter known Whisper acoustic hallucinations on background noise/hum
      const lower = clean.toLowerCase();
      const hallucinationPatterns = [
        /\b(cha\s*cha)\b/i,
        /\b(tch\s*tch)\b/i,
        /\b(al-azhar|al azhar)\b/i,
        /\b(talk to sisma|septic|bad drinks|principal tendulia)\b/i,
        /\b(subtitles by|thanks for watching)\b/i,
      ];
      for (const pat of hallucinationPatterns) {
        if (pat.test(lower)) {
          console.log(`[InterviewPage] 🔇 Ignored Whisper acoustic hallucination: "${clean}"`);
          return;
        }
      }

      // 3. Intelligent Role & Echo Classification
      const classification = classifyUtterance(transcribedText, {
        activeSuggestion: ollama.suggestion,
        activeQuestion: activeQuestion,
        hasActiveSuggestion: Boolean(ollama.suggestion && ollama.suggestion.trim().length > 10),
      });

      console.log(
        `[InterviewPage] 🗣️ Segment classified as: ${classification.role.toUpperCase()} (confidence: ${classification.confidence}, reason: ${classification.reason})`
      );

      // Ignore noise or filler segments completely
      if (classification.role === 'filler') {
        console.log(`[InterviewPage] 🤫 Ignored filler/noise snippet: "${clean}"`);
        return;
      }

      if (classification.role === 'answer') {
        // Candidate speaking or reading their answer!
        // Record under Candidate badge in live transcript and preserve AI suggestion on screen
        transcription.addVoiceAnswer(transcribedText);
        console.log('[InterviewPage] 🔒 Candidate answer detected — AI Coach response preserved on screen.');
        return;
      }

      // 4. Rate-limit & generation debounce guard:
      // Don't fire if already generating, or if triggered within 2.5s
      const now = Date.now();
      if (ollama.isGenerating) {
        console.log(`[InterviewPage] ⏳ Generation already active, skipping new question trigger: "${clean}"`);
        return;
      }
      if (now - lastGenerationTimeRef.current < 2500) {
        console.log(`[InterviewPage] ⏳ Debounce active (${now - lastGenerationTimeRef.current}ms < 2500ms), skipping: "${clean}"`);
        return;
      }

      // 5. Genuine Interviewer Question
      lastGenerationTimeRef.current = now;
      transcription.addVoiceQuestion(transcribedText);
      setCurrentQuestion(transcribedText);
      setActiveQuestion(transcribedText);

      // Trigger AI answer generation for the new question immediately
      const recentContext = transcription.transcript
        .slice(-4)
        .map((e) => e.text)
        .join(' ');
      ollama.generateSuggestion(transcribedText, recentContext, chatHistory);
    },
    [transcription, ollama, activeQuestion, chatHistory]
  );

  const audio = useAudio(handleVoiceSegment);

  // AI Health Check on mount
  useEffect(() => {
    ollama.checkHealth().then((status) => {
      setAiConnected(status.status === 'connected');
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Listen for remote audio control from mobile client
  useEffect(() => {
    if (window.electronAPI.onRemoteStartAudio) {
      const unsub = window.electronAPI.onRemoteStartAudio(() => {
        console.log('[InterviewPage] Remote start audio command received from mobile');
        if (!audio.isListening) {
          audio.startListening();
        }
      });
      return () => unsub();
    }
  }, [audio]);

  useEffect(() => {
    if (window.electronAPI.onRemoteStopAudio) {
      const unsub = window.electronAPI.onRemoteStopAudio(() => {
        console.log('[InterviewPage] Remote stop audio command received from mobile');
        if (audio.isListening) {
          audio.stopListening();
        }
      });
      return () => unsub();
    }
  }, [audio]);

  useEffect(() => {
    if (window.electronAPI.onRemoteToggleAudio) {
      const unsub = window.electronAPI.onRemoteToggleAudio(() => {
        console.log('[InterviewPage] Remote toggle audio command received from mobile');
        audio.forceTranscribe();
      });
      return () => unsub();
    }
  }, [audio]);

  useEffect(() => {
    if (window.electronAPI.sendVadState) {
      window.electronAPI.sendVadState(audio.vadState);
    }
  }, [audio.vadState]);

  // Listen for live streaming code chunks
  useEffect(() => {
    if (window.electronAPI.onCodingStream) {
      const unsub = window.electronAPI.onCodingStream((chunk) => {
        setStreamingCode((prev) => prev + chunk);
      });
      return () => unsub();
    }
  }, []);

  // Listen for completed coding solution
  useEffect(() => {
    if (window.electronAPI.onCodingResponse) {
      const unsub = window.electronAPI.onCodingResponse((sol) => {
        setCodingSolution(sol);
        setIsSolvingScreen(false);
        setShowCodingModal(true);
      });
      return () => unsub();
    }
  }, []);

  const handleSnapSolveScreen = async () => {
    setIsSolvingScreen(true);
    setStreamingCode('');
    setShowCodingModal(true);
    try {
      const sol = await window.electronAPI.solveCodingScreen(selectedLanguage);
      setCodingSolution(sol);
    } catch (e: any) {
      console.error('Screen solve failed:', e);
    } finally {
      setIsSolvingScreen(false);
    }
  };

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
        <div className="flex flex-wrap items-center gap-3">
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
                ? '🎙️ Listening for interviewer question...'
                : 'Type a question or start listening'
            }
            className="input-field flex-1 min-w-[200px]"
          />
          <button
            id="btn-ask-ai"
            onClick={handleSubmitQuestion}
            disabled={!currentQuestion.trim() || ollama.isGenerating}
            className="btn-primary px-4 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-50"
          >
            Ask AI
          </button>

          {/* Live Screen Coding Controls */}
          <div className="flex items-center gap-2 border-l border-surface-300/40 pl-3">
            <select
              value={selectedLanguage}
              onChange={(e) => setSelectedLanguage(e.target.value)}
              className="rounded-lg border border-surface-300/40 bg-surface-200/80 px-2.5 py-2 text-xs font-semibold text-slate-200 focus:outline-none focus:border-accent"
            >
              <option value="python">Python</option>
              <option value="typescript">TypeScript</option>
              <option value="java">Java</option>
              <option value="cpp">C++</option>
              <option value="go">Go</option>
            </select>

            <button
              onClick={handleSnapSolveScreen}
              disabled={isSolvingScreen}
              className="flex items-center gap-2 rounded-lg bg-gradient-to-r from-emerald-600 to-teal-600 px-3.5 py-2 text-xs font-bold text-white shadow-md shadow-emerald-950/40 hover:from-emerald-500 hover:to-teal-500 disabled:opacity-50 transition-all active:scale-95"
            >
              <span className={isSolvingScreen ? 'animate-spin' : ''}>
                {isSolvingScreen ? '⏳' : '📸'}
              </span>
              <span>{isSolvingScreen ? 'Solving Screen...' : 'Snap & Solve Screen'}</span>
            </button>
          </div>
        </div>

        {/* Conversational Turn Status + Sync info */}
        <div className="mt-2 flex items-center justify-between">
          <div className="flex items-center gap-2">
            {ollama.isGenerating ? (
              <>
                <div className="h-2.5 w-2.5 rounded-full bg-purple-400 animate-ping" />
                <span className="text-xs font-semibold text-purple-300">
                  ⚡ AI Coach Generating Optimal Answer...
                </span>
              </>
            ) : isCandidateTurn ? (
              <>
                <div className="h-2.5 w-2.5 rounded-full bg-emerald-400 animate-pulse" />
                <span className="text-xs font-semibold text-emerald-300">
                  🟢 AI Answer Ready — Read aloud when ready (Suggestion locked on screen)
                </span>
              </>
            ) : audio.isListening ? (
              <>
                <div className="h-2.5 w-2.5 rounded-full bg-blue-400 animate-pulse" />
                <span className="text-xs font-medium text-slate-200">
                  🎙️ Listening — Auto-detects Interviewer Question vs Your Answer
                </span>
              </>
            ) : (
              <>
                <div className="h-2.5 w-2.5 rounded-full bg-slate-500" />
                <span className="text-xs font-medium text-slate-400">
                  Session Standby — Press <kbd className="bg-surface-300/40 px-1.5 py-0.5 rounded text-slate-300 font-bold mx-0.5">Space</kbd> to start/stop listening
                </span>
              </>
            )}
          </div>

          <div className="flex items-center gap-3">
            {chatHistory.length > 0 && (
              <span className="text-[11px] text-purple-300 bg-purple-500/15 border border-purple-500/30 px-2.5 py-0.5 rounded-full font-mono flex items-center gap-1.5 shadow-sm">
                <span className="h-1.5 w-1.5 rounded-full bg-purple-400 animate-pulse" />
                🧠 Context: {Math.floor(chatHistory.length / 2)} turns active
              </span>
            )}
            <div className="text-xs text-slate-400">
              📱 Mobile Sync Active on <span className="text-emerald-400 font-mono">:3000</span>
            </div>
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
            activeTurn={isCandidateTurn ? 'candidate' : 'interviewer'}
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

      {/* Live Coding Solution Modal / Overlay */}
      {showCodingModal && (
        <CodingSolutionModal
          solution={codingSolution}
          isSolving={isSolvingScreen}
          streamingText={streamingCode}
          onClose={() => setShowCodingModal(false)}
        />
      )}
    </div>
  );
}

function CodingSolutionModal({
  solution,
  isSolving,
  streamingText,
  onClose,
}: {
  solution: CodingSolution | null;
  isSolving: boolean;
  streamingText: string;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    if (solution?.code) {
      navigator.clipboard.writeText(solution.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6 backdrop-blur-md animate-fade-in">
      <div className="flex h-[85vh] w-full max-w-4xl flex-col rounded-2xl border border-emerald-500/30 bg-[#09090f] shadow-2xl shadow-emerald-950/50 overflow-hidden">
        {/* Modal Header */}
        <div className="flex items-center justify-between border-b border-surface-300/30 bg-surface-100/50 px-6 py-4">
          <div className="flex items-center gap-3">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/20 text-emerald-400 font-bold">
              💻
            </span>
            <div>
              <h2 className="text-base font-bold text-slate-100">
                {solution?.problemTitle || (isSolving ? 'Analyzing Screen & Problem...' : 'Live Coding Solution')}
              </h2>
              <span className="text-xs text-slate-400">
                {isSolving ? 'Extracting problem and generating optimal code' : `Language: ${solution?.language?.toUpperCase() || 'PYTHON'}`}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-3">
            {solution?.code && (
              <button
                onClick={handleCopy}
                className="btn-secondary px-3 py-1.5 text-xs font-semibold"
              >
                {copied ? '✓ Copied Code!' : '📋 Copy Code'}
              </button>
            )}
            <button
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-surface-200/50 hover:text-slate-200"
            >
              ✕
            </button>
          </div>
        </div>

        {/* Modal Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {/* Spoken Pitch */}
          {solution?.spokenPitch && (
            <div className="rounded-xl border border-sky-500/30 bg-sky-950/20 p-4">
              <div className="mb-1 text-xs font-bold uppercase tracking-wider text-sky-400">
                🗣️ What To Say Out Loud (30-Second Interviewer Pitch)
              </div>
              <p className="text-sm font-medium leading-relaxed text-sky-200">
                "{solution.spokenPitch}"
              </p>
            </div>
          )}

          {/* Complexity Badges */}
          {solution && (
            <div className="flex flex-wrap items-center gap-3">
              <div className="rounded-lg border border-purple-500/30 bg-purple-950/20 px-3 py-1.5 text-xs font-mono text-purple-300">
                <strong>Time Complexity:</strong> {solution.timeComplexity}
              </div>
              <div className="rounded-lg border border-indigo-500/30 bg-indigo-950/20 px-3 py-1.5 text-xs font-mono text-indigo-300">
                <strong>Space Complexity:</strong> {solution.spaceComplexity}
              </div>
            </div>
          )}

          {/* Code Section */}
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs font-semibold text-slate-400">
              <span>Optimal Production Code</span>
              {isSolving && <span className="animate-pulse text-emerald-400">Generating live...</span>}
            </div>

            <pre className="rounded-xl border border-surface-300/30 bg-black/90 p-4 font-mono text-xs leading-relaxed text-slate-200 overflow-x-auto select-text">
              <code>{solution?.code || streamingText || '// Code will appear here in real-time...'}</code>
            </pre>
          </div>
        </div>
      </div>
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
