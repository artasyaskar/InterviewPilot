/**
 * InterviewPilot — useAudio Hook (VAD Mode)
 *
 * Fully automatic Voice Activity Detection (VAD) pipeline:
 * - Opens microphone once and keeps it open
 * - Monitors RMS volume every 100ms
 * - When speech detected → starts buffering audio
 * - When silence detected for 1.8s → segment complete
 * - Auto-sends segment to Whisper for transcription
 * - Calls onSegmentReady(text) → triggers AI answer
 * - Resets and listens for next question automatically
 *
 * VAD Parameters (tunable):
 *   SPEECH_THRESHOLD   = 0.01 RMS  (volume floor for speech)
 *   SILENCE_DURATION   = 1800ms    (silence gap = end of question)
 *   MIN_SPEECH_DURATION = 800ms    (minimum speech to avoid noise triggers)
 */

import { useState, useRef, useCallback, useEffect } from 'react';

// ── VAD Constants ──────────────────────────────────────────────────────────
const SPEECH_THRESHOLD = 0.025;     // Raised threshold to filter out breathing clicks and low ambient noise/hiss
const SILENCE_DURATION_MS = 900;    // Trigger transcription in under 1 second (900ms) of silence
const MIN_SPEECH_DURATION_MS = 500; // Trigger on questions lasting 0.5s or longer
const VAD_POLL_MS = 100;            // How often to sample volume (ms)

export type VadState = 'idle' | 'listening' | 'speaking' | 'processing';

interface UseAudioReturn {
  // VAD mode
  vadState: VadState;
  isListening: boolean;
  isSpeaking: boolean;
  audioLevel: number;
  // Legacy / device management
  isRecording: boolean;
  duration: number;
  devices: MediaDeviceInfo[];
  selectedDevice: string;
  error: string | null;
  // Actions
  startListening: () => Promise<void>;
  stopListening: () => void;
  forceTranscribe: () => void;
  selectDevice: (deviceId: string) => void;
  // Legacy compat
  startRecording: (deviceId?: string) => Promise<void>;
  stopRecording: () => void;
}

export function useAudio(onSegmentReady?: (text: string) => void): UseAudioReturn {
  const [vadState, setVadState] = useState<VadState>('idle');
  const [audioLevel, setAudioLevel] = useState(0);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDevice, setSelectedDevice] = useState('default');
  const [error, setError] = useState<string | null>(null);
  const [duration, setDuration] = useState(0);

  // Core audio refs
  const streamRef = useRef<MediaStream | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const suspendUntilRef = useRef<number>(0);

  // VAD state refs (using refs to avoid stale closures in the VAD loop)
  const vadActiveRef = useRef(false);      // Is VAD loop running?
  const speakingRef = useRef(false);       // Currently detecting speech?
  const speechStartRef = useRef(0);        // When did this speech segment start?
  const silenceStartRef = useRef(0);       // When did silence begin?
  const vadTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const animationFrameRef = useRef<number>(0);
  const onSegmentReadyRef = useRef(onSegmentReady);

  // Keep callback ref up to date
  useEffect(() => {
    onSegmentReadyRef.current = onSegmentReady;
  }, [onSegmentReady]);

  // ── Device Enumeration ─────────────────────────────────────────────────

  useEffect(() => {
    const enumerate = async () => {
      try {
        const tempStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        tempStream.getTracks().forEach((t) => t.stop());
        const allDevices = await navigator.mediaDevices.enumerateDevices();
        setDevices(allDevices.filter((d) => d.kind === 'audioinput'));
      } catch (err) {
        console.warn('[VAD] Could not enumerate audio devices:', err);
      }
    };
    enumerate();
  }, []);

  // ── Audio Level (visual only) ──────────────────────────────────────────

  const updateAudioLevel = useCallback(() => {
    if (!analyserRef.current || !vadActiveRef.current) return;
    const dataArray = new Uint8Array(analyserRef.current.fftSize);
    analyserRef.current.getByteTimeDomainData(dataArray);
    let sum = 0;
    for (let i = 0; i < dataArray.length; i++) {
      const v = (dataArray[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / dataArray.length);
    setAudioLevel(Math.min(1, rms * 4));
    animationFrameRef.current = requestAnimationFrame(updateAudioLevel);
  }, []);

  // ── Segment Processing ─────────────────────────────────────────────────

  const processSegment = useCallback(async () => {
    if (chunksRef.current.length === 0) return;

    setVadState('processing');
    const blob = new Blob(chunksRef.current, { type: 'audio/webm' });
    chunksRef.current = [];

    try {
      const buffer = await blob.arrayBuffer();
      const result = await window.electronAPI.sendAudioChunk(buffer);
      if (result && result.text && result.text.trim().length > 2) {
        console.log(`[VAD] Transcribed: "${result.text.trim()}"`);
        onSegmentReadyRef.current?.(result.text.trim());
      }
    } catch (err) {
      console.error('[VAD] Transcription failed:', err);
    }

    // Return to listening if still active
    if (vadActiveRef.current) {
      setVadState('listening');
    }
  }, []);

  // ── VAD Poll Loop ──────────────────────────────────────────────────────

  const startVadLoop = useCallback(() => {
    if (vadTimerRef.current) clearInterval(vadTimerRef.current);

    vadTimerRef.current = setInterval(() => {
      if (!analyserRef.current || !vadActiveRef.current) return;

      const now = Date.now();
      if (now < suspendUntilRef.current) return;

      const dataArray = new Uint8Array(analyserRef.current.fftSize);
      analyserRef.current.getByteTimeDomainData(dataArray);
      let sum = 0;
      for (let i = 0; i < dataArray.length; i++) {
        const v = (dataArray[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / dataArray.length);
      const isSpeechNow = rms > SPEECH_THRESHOLD;

      if (isSpeechNow) {
        if (!speakingRef.current) {
          // Speech just started
          speakingRef.current = true;
          speechStartRef.current = now;
          silenceStartRef.current = 0;

          // Start MediaRecorder for this segment
          if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'inactive') {
            chunksRef.current = [];
            mediaRecorderRef.current.start(100);
            setVadState('speaking');
          }
        }
        // Reset silence timer while speech continues
        silenceStartRef.current = 0;
      } else {
        // Silence
        if (speakingRef.current) {
          if (silenceStartRef.current === 0) {
            silenceStartRef.current = now;
          }

          const silenceDuration = now - silenceStartRef.current;

          if (silenceDuration >= SILENCE_DURATION_MS) {
            // Silence long enough — end of question
            const speechDuration = now - speechStartRef.current;
            speakingRef.current = false;
            silenceStartRef.current = 0;

            // Stop recorder and collect segment
            if (
              mediaRecorderRef.current &&
              mediaRecorderRef.current.state === 'recording'
            ) {
              mediaRecorderRef.current.stop();

              if (speechDuration >= MIN_SPEECH_DURATION_MS) {
                // Wait a tiny bit for ondataavailable to flush
                setTimeout(() => processSegment(), 200);
              } else {
                // Too short — probably noise, discard
                chunksRef.current = [];
                setVadState('listening');
              }
            }
          }
        }
      }
    }, VAD_POLL_MS);
  }, [processSegment]);

  // ── Start Listening ────────────────────────────────────────────────────

  const startListening = useCallback(async () => {
    try {
      setError(null);
      const targetDevice = selectedDevice;

      // Get microphone stream
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: targetDevice !== 'default' ? { exact: targetDevice } : undefined,
          echoCancellation: true,
          noiseSuppression: true,
          sampleRate: 16000,
        },
      });
      streamRef.current = stream;

      // AudioContext for level monitoring and VAD
      const audioContext = new AudioContext();
      const source = audioContext.createMediaStreamSource(stream);
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0.3;
      source.connect(analyser);
      audioContextRef.current = audioContext;
      analyserRef.current = analyser;

      // MediaRecorder (inactive until speech detected)
      const mediaRecorder = new MediaRecorder(stream, {
        mimeType: 'audio/webm;codecs=opus',
      });
      mediaRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };
      mediaRecorder.onstop = () => {
        // Handled in VAD loop after stop
      };
      mediaRecorderRef.current = mediaRecorder;

      // Notify main process
      await window.electronAPI.startAudio(targetDevice);

      vadActiveRef.current = true;
      speakingRef.current = false;
      silenceStartRef.current = 0;
      chunksRef.current = [];

      setVadState('listening');

      // Start VAD polling loop
      startVadLoop();

      // Start visual level animation
      updateAudioLevel();

      console.log('[VAD] Listening started. Waiting for interviewer speech...');
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to access microphone';
      if (message.includes('Permission denied') || message.includes('NotAllowedError')) {
        setError('Microphone access denied. Please allow microphone permissions.');
      } else if (message.includes('NotFoundError')) {
        setError('No microphone found. Please connect a microphone.');
      } else {
        setError(message);
      }
      console.error('[VAD] Start failed:', err);
    }
  }, [selectedDevice, startVadLoop, updateAudioLevel]);

  // ── Stop Listening ─────────────────────────────────────────────────────

  const stopListening = useCallback(() => {
    vadActiveRef.current = false;
    speakingRef.current = false;

    if (vadTimerRef.current) {
      clearInterval(vadTimerRef.current);
      vadTimerRef.current = null;
    }

    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    mediaRecorderRef.current = null;

    if (audioContextRef.current) {
      audioContextRef.current.close();
      audioContextRef.current = null;
      analyserRef.current = null;
    }

    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }

    if (animationFrameRef.current) {
      cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = 0;
    }

    window.electronAPI.stopAudio();
    chunksRef.current = [];

    setVadState('idle');
    setAudioLevel(0);
    setDuration(0);

    console.log('[VAD] Listening stopped.');
  }, []);

  const selectDevice = useCallback((deviceId: string) => {
    setSelectedDevice(deviceId);
  }, []);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      vadActiveRef.current = false;
      if (vadTimerRef.current) clearInterval(vadTimerRef.current);
      if (mediaRecorderRef.current) {
        try { mediaRecorderRef.current.stop(); } catch { /* ok */ }
      }
      if (audioContextRef.current) audioContextRef.current.close();
      if (streamRef.current) streamRef.current.getTracks().forEach((t) => t.stop());
      if (animationFrameRef.current) cancelAnimationFrame(animationFrameRef.current);
    };
  }, []);

  const forceTranscribe = useCallback(() => {
    if (!vadActiveRef.current) return;
    
    console.log('[VAD] Force transcribe triggered (suspend VAD for 1s to ignore mechanical clicks)');
    // Suspend VAD for 1 second so keyboard clicks don't retrigger it
    suspendUntilRef.current = Date.now() + 1000;

    // Stop recording unconditionally
    if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
      mediaRecorderRef.current.stop();
    }
    
    speakingRef.current = false;
    silenceStartRef.current = 0;
    
    // Tiny delay allows mediaRecorder ondataavailable to push the final chunk
    setTimeout(() => {
      if (chunksRef.current.length > 0) {
        processSegment();
      }
    }, 100);
  }, [processSegment]);

  // Listen for external trigger (e.g., Spacebar from InterviewPage)
  useEffect(() => {
    const handleForce = () => forceTranscribe();
    window.addEventListener('force-transcribe', handleForce);
    return () => window.removeEventListener('force-transcribe', handleForce);
  }, [forceTranscribe]);

  const isListening = vadState !== 'idle';
  const isSpeaking = vadState === 'speaking';

  return {
    vadState,
    isListening,
    isSpeaking,
    audioLevel,
    // Legacy compat for ControlBar
    isRecording: isListening,
    duration,
    devices,
    selectedDevice,
    error,
    startListening,
    stopListening,
    forceTranscribe,
    selectDevice,
    // Legacy compat aliases
    startRecording: startListening,
    stopRecording: stopListening,
  };
}
