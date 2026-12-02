import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  classifyUtterance,
  isWhisperHallucination,
} = require('../dist-electron/shared/speechClassifier.js');
const {
  computeFrameSpeechStats,
  downsampleFloat32,
  encodePcm16Wav,
  isSpeechFrame,
  shouldUploadSegment,
} = require('../dist-electron/shared/pcmWavEncoder.js');
const { decodeWav16kToFloat32 } = require('../dist-electron/main/services/speakerAttributionService.js');
const { TranscriptionService } = require('../dist-electron/main/services/transcriptionService.js');
const { LocalWhisperService } = require('../dist-electron/main/services/localWhisperService.js');
const {
  DEFAULT_ADAPTIVE_ENDPOINTING_CONFIG,
} = require('../dist-electron/main/services/conversationTurnManager.js');
const { GroqService } = require('../dist-electron/main/services/groqService.js');

test('Hearing Fix: Follow-up Questions Reusing Answer Terms Classify as INTERVIEWER (Never CANDIDATE)', () => {
  const prevAnswer =
    'In the RESOLVE 3U CubeSat demonstrator, I work with Raspberry Pi 5 for thermal payload processing over UART, OpenSCAD for the 3U structure, ESP32 for LoRa SX1276 telemetry, Room SQLite and BLE GATT on AFTERNET, and Vertex AI retries in my backend.';

  const followUps = [
    'Tell me about the raspberry pi 5 that you work with.',
    'Walk me through the OpenSCAD structure you designed.',
    'Explain how your BLE GATT store-carry-forward syncs.',
    'Can you explain the LoRa SX1276 telemetry link you built?',
    'How did you handle Vertex AI retries in your backend?',
    'Describe the Room SQLite schema you used.',
  ];

  for (const q of followUps) {
    const cls = classifyUtterance(q, {
      activeSuggestion: prevAnswer,
      hasActiveSuggestion: true,
      phase: 'CANDIDATE_ANSWERING',
    });
    assert.equal(cls.role, 'question', `Expected INTERVIEWER question for "${q}", got ${cls.role} (${cls.reason})`);
  }

  // Candidate 1st-person answers sharing the same vocabulary must STILL classify as CANDIDATE!
  const candidateAnswers = [
    'Yeah so in my build I used Raspberry Pi 5 for thermal payload processing over UART.',
    'I wired Room SQLite with transactional commits before ACK STORED in AFTERNET.',
  ];
  for (const a of candidateAnswers) {
    const cls = classifyUtterance(a, {
      activeSuggestion: prevAnswer,
      hasActiveSuggestion: true,
      phase: 'CANDIDATE_ANSWERING',
    });
    assert.equal(cls.role, 'answer', `Expected CANDIDATE answer for "${a}", got ${cls.role}`);
  }
});

test('Whisper Gibberish Loop Filter Rejects Artifacts Without Dropping Real Probes', () => {
  assert.equal(isWhisperHallucination('Atau, Rene, Ngoode. Atau, Rene, Ngoode.'), true);
  assert.equal(isWhisperHallucination('Thank you.'), true);
  assert.equal(isWhisperHallucination('Tumira Kahnkar deimas.', { languageMode: 'en' }), false); // not repeated
  assert.equal(isWhisperHallucination('Why SQLite?'), false);
  assert.equal(isWhisperHallucination('Tell me about your CubeSat structure.'), false);
});

test('PCM 16kHz WAV Pre-Roll Encoder & ZCR Voice Gate', () => {
  // Generate 0.5s of 440Hz speech-band sine wave at 48kHz -> downsample -> encode WAV -> decode cleanly
  const srcRate = 48000;
  const len = srcRate * 0.5;
  const raw48k = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    raw48k[i] = 0.25 * Math.sin((2 * Math.PI * 440 * i) / srcRate);
  }
  const down16k = downsampleFloat32(raw48k, srcRate, 16000);
  assert.equal(down16k.length, 8000);

  const stats = computeFrameSpeechStats(down16k.slice(0, 1024));
  assert.ok(stats.rms > 0.12);
  assert.ok(stats.zcr >= 0.01 && stats.zcr <= 0.45);
  assert.equal(isSpeechFrame(stats, 0.022), true);

  // DC offset thump (0 crossings) and silent rustle rejected
  const dcThump = new Float32Array(512).fill(0.2);
  assert.equal(isSpeechFrame(computeFrameSpeechStats(dcThump), 0.022), false);
  assert.equal(
    shouldUploadSegment({ durationMs: 220, voicedFrameCount: 4, peakRms: 0.1, noiseFloor: 0.01 }),
    false
  );
  assert.equal(
    shouldUploadSegment({ durationMs: 650, voicedFrameCount: 6, peakRms: 0.08, noiseFloor: 0.01 }),
    true
  );

  const wavBuf = Buffer.from(encodePcm16Wav(down16k, 16000));
  assert.equal(TranscriptionService.detectAudioFormat(wavBuf).mimeType, 'audio/wav');
  const decoded = decodeWav16kToFloat32(wavBuf);
  assert.ok(decoded && decoded.length === 8000, 'Node WAV decoder must read browser-encoded PCM16 WAV cleanly');
});

test('Hybrid Free ASR: Zero Key-Poisoning on Fetch Failure & Automatic Local Fallback', async () => {
  const rateLimitedKeys = [];
  let cloudCalls = 0;
  let localCalls = 0;

  const tr = new TranscriptionService({
    getApiKey: () => 'gsk_healthy_key_1234567890abcdef',
    reportRateLimit: (key, sec) => {
      rateLimitedKeys.push({ key, sec });
      return key;
    },
    asrMode: 'hybrid_free',
    fetchFn: async () => {
      cloudCalls++;
      throw new TypeError('fetch failed');
    },
    localTranscriber: async () => {
      localCalls++;
      return {
        text: 'Tell me about your Quesat structure.',
        rawText: 'Tell me about your Quesat structure.',
        segments: [],
        language: 'en',
        modelUsed: 'local:base.en',
      };
    },
  });

  const wavStub = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'ascii');
  const res = await tr.transcribe(wavStub);

  assert.equal(cloudCalls, 2, 'Should retry cloud once before instant local failover');
  assert.equal(localCalls, 1, 'Should fall back to local faster-whisper cleanly');
  assert.equal(rateLimitedKeys.length, 0, 'MUST NEVER poison healthy Groq keys on socket/network errors');
  assert.equal(res.modelUsed, 'local:base.en');
  assert.equal(res.text, 'Tell me about your CubeSat structure.');

  // Explicit 100% Free Local Offline mode skips Groq Cloud completely
  tr.configure({ asrMode: 'local_whisper' });
  const prevCloudCalls = cloudCalls;
  const localOnlyRes = await tr.transcribe(wavStub);
  assert.equal(cloudCalls, prevCloudCalls, 'local_whisper mode must make ZERO cloud calls');
  assert.equal(localCalls, 2);
  assert.equal(localOnlyRes.modelUsed, 'local:base.en');
  tr.dispose();
});

test('Real Persistent Local faster-whisper Python Worker Ping & Clean Shutdown', async (t) => {
  const workerScript = path.join(process.cwd(), 'tools', 'local_whisper_worker.py');
  const lw = new LocalWhisperService({
    pythonPath: 'python',
    modelName: 'base.en',
    workerPath: workerScript,
  });

  t.after(() => {
    lw.dispose();
  });

  const pong = await lw.ping(8_000);
  assert.equal(pong.ok, true);
  assert.equal(pong.pong, true);
  assert.equal(lw.getStatus().running, true);

  lw.dispose();
  assert.equal(lw.getStatus().running, false);
});

test('End-to-End Speed Calibration: Fast Endpointing & Dual-Tier Groq Model Routing', () => {
  assert.ok(DEFAULT_ADAPTIVE_ENDPOINTING_CONFIG.shortFollowUpSilenceMs <= 450);
  assert.ok(DEFAULT_ADAPTIVE_ENDPOINTING_CONFIG.bargeInSilenceMs <= 450);
  assert.ok(DEFAULT_ADAPTIVE_ENDPOINTING_CONFIG.multiPartGraceMs <= 950);

  const groq = new GroqService();
  assert.equal(
    groq.selectModelForTurn({
      adaptiveBucket: 'quick',
      mode: 'personal',
      isShortIdentity: true,
    }),
    'openai/gpt-oss-20b'
  );
  assert.equal(
    groq.selectModelForTurn({
      adaptiveBucket: 'quick',
      mode: 'technical',
      isShortIdentity: false,
    }),
    'openai/gpt-oss-20b'
  );
  assert.equal(
    groq.selectModelForTurn({
      adaptiveBucket: 'normal',
      mode: 'personal',
      isShortIdentity: false,
    }),
    'openai/gpt-oss-120b'
  );
  assert.equal(
    groq.selectModelForTurn({
      adaptiveBucket: 'deep',
      mode: 'technical',
      isShortIdentity: false,
    }),
    'openai/gpt-oss-120b'
  );
});
