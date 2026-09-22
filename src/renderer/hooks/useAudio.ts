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
const SPEECH_THRESHOLD = 0.02;      // Standard microphone speech detection threshold
const SILENCE_DURATION_MS = 1200;   // 1.2s silence gap = end of question
const MIN_SPEECH_DURATION_MS = 400; // Minimum speech to avoid noise triggers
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

  // Audio state refs
  const vadActiveRef = useRef(false);      // Is mic active?
  const speakingRef = useRef(false);       // Are we currently recording?
  const vadTimerRef = useRef<NodeJS.Timeout | null>(null);
  const speechStartRef = useRef<number>(0);
  const silenceStartRef = useRef<number>(0);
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
        if (typeof navigator === 'undefined' || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          console.log('[VAD] navigator.mediaDevices not available on this origin (remote web/mobile mode). Using Laptop Host Mic.');
          setDevices([
            {
              deviceId: 'default',
              label: '💻 Laptop Host Microphone',
              kind: 'audioinput',
              groupId: 'default',
              toJSON: () => ({}),
            },
          ]);
          return;
        }
        const tempStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        tempStream.getTracks().forEach((t) => t.stop());
        const allDevices = await navigator.mediaDevices.enumerateDevices();
        setDevices(allDevices.filter((d) => d.kind === 'audioinput'));
      } catch (err) {
        console.warn('[VAD] Could not enumerate audio devices:', err);
        setDevices([
          {
            deviceId: 'default',
            label: 'Default Microphone',
            kind: 'audioinput',
            groupId: 'default',
            toJSON: () => ({}),
          },
        ]);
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
    const level = Math.min(1, rms * 4);
    setAudioLevel(level);
    if (window.electronAPI?.sendAudioLevel) {
      window.electronAPI.sendAudioLevel(level);
    }
    animationFrameRef.current = requestAnimationFrame(updateAudioLevel);
  }, []);

  // ── Segment Processing ─────────────────────────────────────────────────

  const processSegment = useCallback(async () => {
    if (chunksRef.current.length === 0) return;

    setVadState('processing');
    window.electronAPI?.sendVadState?.('processing');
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
      window.electronAPI?.sendVadState?.('listening');
    }
  }, []);

  // ── VAD Poll Loop (Automatic Voice Activity Detection) ───────────────────

  const startVadLoop = useCallback(() => {
    if (vadTimerRef.current) clearInterval(vadTimerRef.current);

    vadTimerRef.current = setInterval(() => {
      if (!analyserRef.current || !vadActiveRef.current) return;

      const dataArray = new Uint8Array(analyserRef.current.fftSize);
      analyserRef.current.getByteTimeDomainData(dataArray);
      let sum = 0;
      for (let i = 0; i < dataArray.length; i++) {
        const v = (dataArray[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / dataArray.length);
      const isSpeechNow = rms > SPEECH_THRESHOLD;
      const now = Date.now();

      if (isSpeechNow) {
        if (!speakingRef.current) {
          console.log(`[VAD] 🗣️ Voice detected (RMS: ${rms.toFixed(4)} > ${SPEECH_THRESHOLD}). Starting segment recording...`);
          speakingRef.current = true;
          speechStartRef.current = now;
          silenceStartRef.current = 0;

          if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'inactive') {
            chunksRef.current = [];
            mediaRecorderRef.current.start(100);
            setVadState('speaking');
            window.electronAPI?.sendVadState?.('speaking');
          }
        }
        silenceStartRef.current = 0;
      } else {
        if (speakingRef.current) {
          if (silenceStartRef.current === 0) {
            silenceStartRef.current = now;
          }

          const silenceDuration = now - silenceStartRef.current;

          if (silenceDuration >= SILENCE_DURATION_MS) {
            const speechDuration = now - speechStartRef.current;
            console.log(`[VAD] 🤫 End of speech detected (${speechDuration}ms). Transcribing question...`);
            speakingRef.current = false;
            silenceStartRef.current = 0;

            if (
              mediaRecorderRef.current &&
              mediaRecorderRef.current.state === 'recording'
            ) {
              mediaRecorderRef.current.stop();

              if (speechDuration >= MIN_SPEECH_DURATION_MS) {
                setTimeout(() => processSegment(), 150);
              } else {
                console.log('[VAD] Audio snippet too short, discarding noise.');
                chunksRef.current = [];
                setVadState('listening');
                window.electronAPI?.sendVadState?.('listening');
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

      // Check if navigator.mediaDevices is supported in this browser context (e.g. mobile HTTP)
      if (typeof navigator === 'undefined' || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        console.log('[VAD] Remote client detected. Instructing laptop host to start recording...');
        await window.electronAPI.startAudio(targetDevice);
        vadActiveRef.current = true;
        setVadState('listening');
        return;
      }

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
      window.electronAPI?.sendVadState?.('listening');

      // Start automatic voice activity detection loop
      startVadLoop();

      // Start visual level animation
      updateAudioLevel();

      console.log('[VAD] 🎧 Automatic Voice Activity Detection active. Listening for speech...');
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

    if (typeof navigator === 'undefined' || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      console.log('[VAD] Remote client detected. Instructing laptop host to stop recording...');
      window.electronAPI.stopAudio();
      setVadState('idle');
      setAudioLevel(0);
      setDuration(0);
      return;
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
    window.electronAPI?.sendVadState?.('idle');
    setAudioLevel(0);
    setDuration(0);

    console.log('[VAD] Listening stopped.');
  }, []);

  // Remote mode: mirror host audio level and vad state
  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const unsubLevel = window.electronAPI?.onAudioLevel?.((lvl) => setAudioLevel(lvl));
      const unsubVad = (window.electronAPI as any)?.onVadState?.((d: any) => {
        if (d?.state) {
          setVadState(d.state);
          vadActiveRef.current = d.state !== 'idle';
        }
      });
      return () => {
        unsubLevel?.();
        unsubVad?.();
      };
    }
  }, []);

  const selectDevice = useCallback((deviceId: string) => {
    setSelectedDevice(deviceId);
  }, []);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      vadActiveRef.current = false;
      if (mediaRecorderRef.current) {
        try { mediaRecorderRef.current.stop(); } catch { /* ok */ }
      }
      if (audioContextRef.current) audioContextRef.current.close();
      if (streamRef.current) streamRef.current.getTracks().forEach((t) => t.stop());
      if (animationFrameRef.current) cancelAnimationFrame(animationFrameRef.current);
    };
  }, []);

  const forceTranscribe = useCallback(() => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      if (vadActiveRef.current) {
        stopListening();
      } else {
        startListening();
      }
      return;
    }

    if (!vadActiveRef.current) return;
    
    if (speakingRef.current) {
      // 2nd Press: Stop and transcribe
      console.log('[VAD] Spacebar: Stop recording and transcribe');
      if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
        mediaRecorderRef.current.stop();
      }
      speakingRef.current = false;
      
      // Delay allows mediaRecorder ondataavailable to push the final chunk
      setTimeout(() => {
        if (chunksRef.current.length > 0) {
          processSegment();
        } else {
          setVadState('listening');
        }
      }, 100);
    } else {
      // 1st Press: Start recording
      console.log('[VAD] Spacebar: Start manual recording');
      if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'inactive') {
        chunksRef.current = [];
        mediaRecorderRef.current.start(100);
        speakingRef.current = true;
        setVadState('speaking');
      }
    }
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
