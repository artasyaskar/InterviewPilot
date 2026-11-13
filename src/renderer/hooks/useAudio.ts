/**
 * InterviewPilot — useAudio Hook (Adaptive Rolling VAD + Live Interim Captions, v3.3)
 *
 * Upgraded real-time speech capture:
 * - Adaptive ambient noise floor calibration over first 400ms
 * - Fast 850ms silence endpointing for snappy interviewer turnaround
 * - Rolling 5.5s max segment flush while candidate is speaking so mid-answer
 *   interviewer interruptions are transcribed & preempted immediately
 * - Optional parallel Web SpeechRecognition interim captions (<200ms preview)
 * - Passes server turn metadata (`handledByServer`, `role`, `isBargeIn`) to callback
 */

import { useState, useRef, useCallback, useEffect } from 'react';
import type { TranscriptionResult } from '../../shared/types';
import {
  computeFrameSpeechStats,
  downsampleFloat32,
  encodePcm16Wav,
  isSpeechFrame,
  shouldUploadSegment,
} from '../../shared/pcmWavEncoder';

// ── VAD Constants ──────────────────────────────────────────────────────────
const DEFAULT_SPEECH_THRESHOLD = 0.022;
const SILENCE_DURATION_MS = 620;
const MIN_SPEECH_DURATION_MS = 360;
const MAX_ROLLING_SEGMENT_MS = 4800;
const PREROLL_MS = 320;
const OVERLAP_MS = 250;
const VAD_POLL_MS = 80;
const TARGET_SAMPLE_RATE = 16000;

export type VadState = 'idle' | 'listening' | 'speaking' | 'processing';

interface UseAudioReturn {
  vadState: VadState;
  isListening: boolean;
  isSpeaking: boolean;
  audioLevel: number;
  interimText: string;
  noiseFloor: number;
  isRecording: boolean;
  duration: number;
  devices: MediaDeviceInfo[];
  selectedDevice: string;
  error: string | null;
  startListening: () => Promise<void>;
  stopListening: () => void;
  forceTranscribe: () => void;
  selectDevice: (deviceId: string) => void;
  startRecording: (deviceId?: string) => Promise<void>;
  stopRecording: () => void;
}

export function useAudio(
  onSegmentReady?: (text: string, meta?: TranscriptionResult) => void
): UseAudioReturn {
  const [vadState, setVadState] = useState<VadState>('idle');
  const [audioLevel, setAudioLevel] = useState(0);
  const [interimText, setInterimText] = useState('');
  const [noiseFloor, setNoiseFloor] = useState(0.008);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDevice, setSelectedDevice] = useState('default');
  const [error, setError] = useState<string | null>(null);
  const [duration, setDuration] = useState(0);

  // Core audio refs
  const streamRef = useRef<MediaStream | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const filterNodeRef = useRef<BiquadFilterNode | null>(null);
  const muteGainRef = useRef<GainNode | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recognitionRef = useRef<any>(null);
  const chunksRef = useRef<Blob[]>([]);
  const pcmModeRef = useRef<boolean>(false);

  // PCM pre-roll & voice gate state refs
  const pcmPreRollRef = useRef<Float32Array[]>([]);
  const pcmPreRollSamplesRef = useRef<number>(0);
  const pcmSpeechFramesRef = useRef<Float32Array[]>([]);
  const pcmSpeechSamplesRef = useRef<number>(0);
  const onsetConsecutiveRef = useRef<number>(0);
  const voicedFramesCountRef = useRef<number>(0);
  const segmentPeakRmsRef = useRef<number>(0);
  const emaNoiseFloorRef = useRef<number>(0.008);

  // Audio state refs
  const vadActiveRef = useRef(false);
  const speakingRef = useRef(false);
  const vadTimerRef = useRef<NodeJS.Timeout | null>(null);
  const speechStartRef = useRef<number>(0);
  const silenceStartRef = useRef<number>(0);
  const animationFrameRef = useRef<number>(0);
  const thresholdRef = useRef<number>(DEFAULT_SPEECH_THRESHOLD);
  const noiseSamplesRef = useRef<number[]>([]);
  const chunkSeqRef = useRef<number>(0);
  const onSegmentReadyRef = useRef(onSegmentReady);

  useEffect(() => {
    onSegmentReadyRef.current = onSegmentReady;
  }, [onSegmentReady]);

  // ── Device Enumeration ─────────────────────────────────────────────────
  useEffect(() => {
    const enumerate = async () => {
      try {
        if (
          typeof navigator === 'undefined' ||
          !navigator.mediaDevices ||
          !navigator.mediaDevices.getUserMedia
        ) {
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

  // ── Upload Audio Buffer (WAV or WebM) to Whisper Pipeline ──────────────
  const uploadAudioBuffer = useCallback(
    async (
      buffer: ArrayBuffer,
      segmentMeta?: { seq?: number; startMs?: number; endMs?: number; rmsPeak?: number }
    ) => {
      if (!buffer || buffer.byteLength === 0) return;
      setVadState('processing');
      window.electronAPI?.sendVadState?.('processing');

      try {
        const result = await window.electronAPI.sendAudioChunk(buffer, segmentMeta);
        if (result && result.text && result.text.trim().length > 1) {
          onSegmentReadyRef.current?.(result.text.trim(), result);
        }
      } catch (err) {
        console.error('[VAD] Transcription failed:', err);
      }

      setInterimText('');
      if (vadActiveRef.current) {
        setVadState(speakingRef.current ? 'speaking' : 'listening');
        window.electronAPI?.sendVadState?.(speakingRef.current ? 'speaking' : 'listening');
      }
    },
    []
  );

  const uploadAudioBlob = useCallback(
    async (blobs: Blob[], segmentMeta?: { seq?: number; startMs?: number; endMs?: number; rmsPeak?: number }) => {
      if (!blobs || blobs.length === 0) return;
      const blob = new Blob(blobs, { type: 'audio/webm' });
      const buffer = await blob.arrayBuffer();
      await uploadAudioBuffer(buffer, segmentMeta);
    },
    [uploadAudioBuffer]
  );

  const flushPcmSegment = useCallback(
    (carryOverlap: boolean) => {
      const frames = pcmSpeechFramesRef.current;
      const totalSamples = pcmSpeechSamplesRef.current;
      const peakRms = segmentPeakRmsRef.current;
      const voicedFrames = voicedFramesCountRef.current;
      const durationMs = Math.round((totalSamples * 1000) / TARGET_SAMPLE_RATE);

      pcmSpeechFramesRef.current = [];
      pcmSpeechSamplesRef.current = 0;
      voicedFramesCountRef.current = 0;
      segmentPeakRmsRef.current = 0;

      if (totalSamples === 0 || frames.length === 0) {
        if (!carryOverlap) {
          speakingRef.current = false;
          onsetConsecutiveRef.current = 0;
          if (vadActiveRef.current) {
            setVadState('listening');
            window.electronAPI?.sendVadState?.('listening');
          }
        }
        return;
      }

      const merged = new Float32Array(totalSamples);
      let offset = 0;
      for (const f of frames) {
        merged.set(f, offset);
        offset += f.length;
      }

      if (carryOverlap) {
        const overlapTarget = Math.round((OVERLAP_MS / 1000) * TARGET_SAMPLE_RATE);
        if (merged.length > overlapTarget) {
          const tail = merged.slice(merged.length - overlapTarget);
          pcmSpeechFramesRef.current = [tail];
          pcmSpeechSamplesRef.current = tail.length;
          voicedFramesCountRef.current = 2;
          segmentPeakRmsRef.current = peakRms * 0.8;
          speechStartRef.current = Date.now() - OVERLAP_MS;
          speakingRef.current = true;
        }
      } else {
        speakingRef.current = false;
        onsetConsecutiveRef.current = 0;
        if (vadActiveRef.current) {
          setVadState('listening');
          window.electronAPI?.sendVadState?.('listening');
        }
      }

      if (
        !shouldUploadSegment({
          durationMs,
          voicedFrameCount: voicedFrames,
          peakRms,
          noiseFloor: emaNoiseFloorRef.current,
        })
      ) {
        return;
      }

      const seq = ++chunkSeqRef.current;
      const endMs = Date.now();
      const startMs = Math.max(0, endMs - durationMs);
      const wavBuffer = encodePcm16Wav(merged, TARGET_SAMPLE_RATE);
      void uploadAudioBuffer(wavBuffer, {
        seq,
        startMs,
        endMs,
        rmsPeak: Number(peakRms.toFixed(4)),
      });
    },
    [uploadAudioBuffer]
  );

  const processSegment = useCallback(async () => {
    const captured = chunksRef.current;
    chunksRef.current = [];
    const seq = ++chunkSeqRef.current;
    const endMs = Date.now();
    const startMs = speechStartRef.current || endMs - 1000;
    await uploadAudioBlob(captured, { seq, startMs, endMs });
  }, [uploadAudioBlob]);

  // ── Create / Reset Fresh MediaRecorder Instance ────────────────────────
  const createRecorder = useCallback((stream: MediaStream): MediaRecorder => {
    const rec = new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus' });
    rec.ondataavailable = (e) => {
      if (e.data.size > 0) chunksRef.current.push(e.data);
    };
    return rec;
  }, []);

  // ── Rolling Flush During Long Answers ──────────────────────────────────
  const flushRollingSegment = useCallback(() => {
    const oldRecorder = mediaRecorderRef.current;
    const stream = streamRef.current;
    if (!oldRecorder || oldRecorder.state !== 'recording' || !stream) return;

    oldRecorder.onstop = () => {
      const batch = chunksRef.current;
      chunksRef.current = [];
      const seq = ++chunkSeqRef.current;
      const endMs = Date.now();
      const startMs = speechStartRef.current || endMs - MAX_ROLLING_SEGMENT_MS;
      void uploadAudioBlob(batch, { seq, startMs, endMs });

      // Immediately resume a clean WebM header stream if still speaking
      if (vadActiveRef.current && speakingRef.current && streamRef.current) {
        const freshRec = createRecorder(streamRef.current);
        mediaRecorderRef.current = freshRec;
        speechStartRef.current = Date.now();
        freshRec.start(100);
      }
    };
    oldRecorder.stop();
  }, [createRecorder, uploadAudioBlob]);

  // ── Adaptive Rolling VAD Poll Loop ─────────────────────────────────────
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

      // Adaptive ambient noise floor over first ~5 samples (~400ms) when idle
      if (!speakingRef.current && noiseSamplesRef.current.length < 6) {
        noiseSamplesRef.current.push(rms);
        const avgNoise =
          noiseSamplesRef.current.reduce((a, b) => a + b, 0) /
          noiseSamplesRef.current.length;
        const adapted = Math.min(0.055, Math.max(0.022, avgNoise * 2.6));
        thresholdRef.current = adapted;
        setNoiseFloor(Number(avgNoise.toFixed(4)));
      }

      const isSpeechNow = rms > thresholdRef.current;
      const now = Date.now();

      if (isSpeechNow) {
        if (!speakingRef.current) {
          speakingRef.current = true;
          speechStartRef.current = now;
          silenceStartRef.current = 0;

          if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'inactive') {
            chunksRef.current = [];
            mediaRecorderRef.current.start(100);
            setVadState('speaking');
            window.electronAPI?.sendVadState?.('speaking');
          }
        } else if (now - speechStartRef.current >= MAX_ROLLING_SEGMENT_MS) {
          // Flush mid-monologue so interviewer barge-ins never sit buffered for 20s!
          flushRollingSegment();
        }
        silenceStartRef.current = 0;
      } else if (speakingRef.current) {
        if (silenceStartRef.current === 0) {
          silenceStartRef.current = now;
        }
        const silenceDuration = now - silenceStartRef.current;
        if (silenceDuration >= SILENCE_DURATION_MS) {
          const speechDuration = now - speechStartRef.current;
          speakingRef.current = false;
          silenceStartRef.current = 0;

          if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
            mediaRecorderRef.current.onstop = () => {
              if (speechDuration >= MIN_SPEECH_DURATION_MS) {
                void processSegment();
              } else {
                chunksRef.current = [];
                if (vadActiveRef.current) {
                  setVadState('listening');
                  window.electronAPI?.sendVadState?.('listening');
                }
              }
            };
            mediaRecorderRef.current.stop();
          }
        }
      }
    }, VAD_POLL_MS);
  }, [flushRollingSegment, processSegment]);

  // ── Optional Browser Live Interim Captions ─────────────────────────────
  const startInterimCaptions = useCallback(() => {
    try {
      // Electron Chromium has no Google WebSpeech key and logs Error: -2 repeatedly
      if (typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent)) {
        return;
      }
      const SR =
        (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
      if (!SR) return;
      let fatalSrError = false;
      const rec = new SR();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = 'en-US';
      rec.onresult = (event: any) => {
        if (!vadActiveRef.current) return;
        let live = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          live += event.results[i][0]?.transcript || '';
        }
        if (live.trim()) {
          setInterimText(live.trim().slice(-140));
        }
      };
      rec.onerror = (ev: any) => {
        const errCode = ev?.error || '';
        if (errCode === 'network' || errCode === 'service-not-allowed' || errCode === 'not-allowed') {
          fatalSrError = true;
        }
      };
      rec.onend = () => {
        if (!fatalSrError && vadActiveRef.current && recognitionRef.current === rec) {
          try {
            rec.start();
          } catch {
            // ignore restart timing errors
          }
        }
      };
      rec.start();
      recognitionRef.current = rec;
    } catch {
      // Optional visual caption enhancement only
    }
  }, []);

  // ── Start Listening ────────────────────────────────────────────────────
  const startListening = useCallback(async () => {
    try {
      setError(null);
      setInterimText('');
      noiseSamplesRef.current = [];
      thresholdRef.current = DEFAULT_SPEECH_THRESHOLD;
      const targetDevice = selectedDevice;

      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices ||
        !navigator.mediaDevices.getUserMedia
      ) {
        await window.electronAPI.startAudio(targetDevice);
        vadActiveRef.current = true;
        setVadState('listening');
        return;
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: targetDevice !== 'default' ? { exact: targetDevice } : undefined,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          sampleRate: 16000,
        },
      });
      streamRef.current = stream;

      const audioContext = new AudioContext();
      const source = audioContext.createMediaStreamSource(stream);
      const highPass = audioContext.createBiquadFilter();
      highPass.type = 'highpass';
      highPass.frequency.value = 100;
      highPass.Q.value = 0.7;

      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0.3;
      source.connect(highPass);
      highPass.connect(analyser);
      audioContextRef.current = audioContext;
      analyserRef.current = analyser;
      filterNodeRef.current = highPass;

      // Prefer zero-clip 16kHz PCM WAV capture with 320ms pre-roll + ZCR voice gate
      let attachedPcm = false;
      if (typeof audioContext.createScriptProcessor === 'function') {
        try {
          const processor = audioContext.createScriptProcessor(2048, 1, 1);
          const muteGain = audioContext.createGain();
          muteGain.gain.value = 0;

          const preRollMaxSamples = Math.round((PREROLL_MS / 1000) * TARGET_SAMPLE_RATE);
          pcmPreRollRef.current = [];
          pcmPreRollSamplesRef.current = 0;
          pcmSpeechFramesRef.current = [];
          pcmSpeechSamplesRef.current = 0;
          onsetConsecutiveRef.current = 0;
          voicedFramesCountRef.current = 0;
          segmentPeakRmsRef.current = 0;
          emaNoiseFloorRef.current = 0.008;

          processor.onaudioprocess = (ev: AudioProcessingEvent) => {
            if (!vadActiveRef.current) return;
            const rawChannel = ev.inputBuffer.getChannelData(0);
            const frame16k = downsampleFloat32(
              new Float32Array(rawChannel),
              audioContext.sampleRate,
              TARGET_SAMPLE_RATE
            );
            const stats = computeFrameSpeechStats(frame16k);
            const now = Date.now();

            if (!speakingRef.current) {
              // Continuous ambient EMA calibration while idle
              const updatedNoise = Math.min(
                0.025,
                Math.max(0.004, emaNoiseFloorRef.current * 0.94 + stats.rms * 0.06)
              );
              emaNoiseFloorRef.current = updatedNoise;
              const startThr = Math.min(0.06, Math.max(0.022, updatedNoise * 2.6));
              thresholdRef.current = startThr;
              setNoiseFloor(Number(updatedNoise.toFixed(4)));

              pcmPreRollRef.current.push(frame16k);
              pcmPreRollSamplesRef.current += frame16k.length;
              while (
                pcmPreRollRef.current.length > 1 &&
                pcmPreRollSamplesRef.current - pcmPreRollRef.current[0].length >= preRollMaxSamples
              ) {
                const dropped = pcmPreRollRef.current.shift()!;
                pcmPreRollSamplesRef.current -= dropped.length;
              }

              if (isSpeechFrame(stats, startThr)) {
                onsetConsecutiveRef.current += 1;
                if (stats.rms > segmentPeakRmsRef.current) segmentPeakRmsRef.current = stats.rms;
                if (onsetConsecutiveRef.current >= 2) {
                  speakingRef.current = true;
                  silenceStartRef.current = 0;
                  const preFrames = pcmPreRollRef.current;
                  pcmPreRollRef.current = [];
                  pcmPreRollSamplesRef.current = 0;
                  pcmSpeechFramesRef.current = [...preFrames];
                  pcmSpeechSamplesRef.current = preFrames.reduce((acc, f) => acc + f.length, 0);
                  speechStartRef.current = now - Math.round((pcmSpeechSamplesRef.current * 1000) / TARGET_SAMPLE_RATE);
                  voicedFramesCountRef.current = 2;
                  setVadState('speaking');
                  window.electronAPI?.sendVadState?.('speaking');
                }
              } else {
                onsetConsecutiveRef.current = 0;
                segmentPeakRmsRef.current = 0;
              }
              return;
            }

            // Currently speaking: append every frame continuously cleanly
            pcmSpeechFramesRef.current.push(frame16k);
            pcmSpeechSamplesRef.current += frame16k.length;
            if (stats.rms > segmentPeakRmsRef.current) segmentPeakRmsRef.current = stats.rms;

            const keepThr = Math.min(0.042, Math.max(0.015, emaNoiseFloorRef.current * 1.7));
            if (isSpeechFrame(stats, keepThr)) {
              voicedFramesCountRef.current += 1;
              silenceStartRef.current = 0;
            } else {
              if (silenceStartRef.current === 0) {
                silenceStartRef.current = now;
              } else if (now - silenceStartRef.current >= SILENCE_DURATION_MS) {
                flushPcmSegment(false);
                return;
              }
            }

            const segDurationMs = (pcmSpeechSamplesRef.current * 1000) / TARGET_SAMPLE_RATE;
            if (segDurationMs >= MAX_ROLLING_SEGMENT_MS) {
              flushPcmSegment(true);
            }
          };

          highPass.connect(processor);
          processor.connect(muteGain);
          muteGain.connect(audioContext.destination);
          processorRef.current = processor;
          muteGainRef.current = muteGain;
          pcmModeRef.current = true;
          attachedPcm = true;
        } catch {
          attachedPcm = false;
        }
      }

      if (!attachedPcm) {
        pcmModeRef.current = false;
        mediaRecorderRef.current = createRecorder(stream);
      }

      // Avoid double phone + laptop recording when running inside mobile browser WebBridge
      const isWebBridge = typeof window !== 'undefined' && Boolean((window as any).__ipBridge);
      if (!isWebBridge) {
        await window.electronAPI.startAudio(targetDevice);
      }

      vadActiveRef.current = true;
      speakingRef.current = false;
      silenceStartRef.current = 0;
      chunksRef.current = [];

      setVadState('listening');
      window.electronAPI?.sendVadState?.('listening');

      if (!attachedPcm) {
        startVadLoop();
      }
      updateAudioLevel();
      startInterimCaptions();

      console.log('[VAD] Adaptive Rolling VAD + Interim Captions active.');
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
  }, [createRecorder, flushPcmSegment, selectedDevice, startInterimCaptions, startVadLoop, updateAudioLevel]);

  // ── Stop Listening ─────────────────────────────────────────────────────
  const stopListening = useCallback(() => {
    vadActiveRef.current = false;
    speakingRef.current = false;
    setInterimText('');

    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        // ignore
      }
      recognitionRef.current = null;
    }

    if (vadTimerRef.current) {
      clearInterval(vadTimerRef.current);
      vadTimerRef.current = null;
    }

    if (processorRef.current) {
      try {
        processorRef.current.onaudioprocess = null;
        processorRef.current.disconnect();
      } catch {
        // ignore
      }
      processorRef.current = null;
    }
    if (filterNodeRef.current) {
      try {
        filterNodeRef.current.disconnect();
      } catch {
        // ignore
      }
      filterNodeRef.current = null;
    }
    if (muteGainRef.current) {
      try {
        muteGainRef.current.disconnect();
      } catch {
        // ignore
      }
      muteGainRef.current = null;
    }
    pcmModeRef.current = false;
    pcmPreRollRef.current = [];
    pcmPreRollSamplesRef.current = 0;
    pcmSpeechFramesRef.current = [];
    pcmSpeechSamplesRef.current = 0;

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      !navigator.mediaDevices.getUserMedia
    ) {
      window.electronAPI.stopAudio();
      setVadState('idle');
      setAudioLevel(0);
      setDuration(0);
      return;
    }

    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      try {
        mediaRecorderRef.current.onstop = null;
        mediaRecorderRef.current.stop();
      } catch {
        // ignore
      }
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

    const isWebBridge = typeof window !== 'undefined' && Boolean((window as any).__ipBridge);
    if (!isWebBridge) {
      window.electronAPI.stopAudio();
    }
    chunksRef.current = [];

    setVadState('idle');
    window.electronAPI?.sendVadState?.('idle');
    setAudioLevel(0);
    setDuration(0);
  }, []);

  // Remote mode: mirror host audio level and vad state
  useEffect(() => {
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      !navigator.mediaDevices.getUserMedia
    ) {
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

  useEffect(() => {
    return () => {
      vadActiveRef.current = false;
      if (recognitionRef.current) {
        try {
          recognitionRef.current.stop();
        } catch {
          // ignore
        }
      }
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          // ok
        }
      }
      if (audioContextRef.current) audioContextRef.current.close();
      if (streamRef.current) streamRef.current.getTracks().forEach((t) => t.stop());
      if (animationFrameRef.current) cancelAnimationFrame(animationFrameRef.current);
    };
  }, []);

  const forceTranscribe = useCallback(() => {
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      !navigator.mediaDevices.getUserMedia
    ) {
      if (vadActiveRef.current) stopListening();
      else void startListening();
      return;
    }

    if (!vadActiveRef.current) return;

    if (pcmModeRef.current) {
      if (speakingRef.current) {
        flushPcmSegment(false);
      }
      return;
    }

    if (speakingRef.current) {
      speakingRef.current = false;
      if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
        mediaRecorderRef.current.onstop = () => {
          void processSegment();
        };
        mediaRecorderRef.current.stop();
      }
    } else if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'inactive') {
      chunksRef.current = [];
      mediaRecorderRef.current.start(100);
      speakingRef.current = true;
      speechStartRef.current = Date.now();
      setVadState('speaking');
    }
  }, [flushPcmSegment, processSegment, startListening, stopListening]);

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
    interimText,
    noiseFloor,
    isRecording: isListening,
    duration,
    devices,
    selectedDevice,
    error,
    startListening,
    stopListening,
    forceTranscribe,
    selectDevice,
    startRecording: startListening,
    stopRecording: stopListening,
  };
}
