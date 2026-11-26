/**
 * InterviewPilot — Milestone 1 Real Windows WASAPI Loopback Capture Verification
 *
 * Proves deterministically on the host Windows machine:
 * 1. Channel A NEVER silently falls back to a microphone (negative tests: simulated error & mic index rejected).
 * 2. Channel A dynamically discovers & captures the default Windows playback WASAPI loopback endpoint.
 * 3. Real spoken English speech played through Windows default speakers (SpeechSynthesizer, zero mic opened)
 *    is captured into 16kHz 16-bit mono WAV with non-silent RMS, valid monotonic timestamps, and seq tracking.
 * 4. If a Groq API key is configured locally, transcribes the captured WAV end-to-end without logging any secrets.
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { AudioLoopbackService } = require('../dist-electron/main/services/audioLoopbackService.js');
const { TranscriptionService } = require('../dist-electron/main/services/transcriptionService.js');
const { groqKeyManager } = require('../dist-electron/main/services/groqKeyManager.js');

function loadLocalGroqKey() {
  const poolKey = groqKeyManager.getActiveKey();
  if (poolKey) return poolKey;
  if (process.env.GROQ_API_KEYS) return process.env.GROQ_API_KEYS.split(',')[0].trim();
  if (process.env.GROQ_API_KEY) return process.env.GROQ_API_KEY.trim();
  try {
    const settingsPath = path.join(process.cwd(), 'data', 'settings.json');
    if (fs.existsSync(settingsPath)) {
      const s = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (s.groqApiKey && !String(s.groqApiKey).includes('••••')) {
        return String(s.groqApiKey).split(',')[0].trim();
      }
    }
  } catch {
    // ignore
  }
  return '';
}

function speakSystemPrompt(text) {
  const safeText = text.replace(/'/g, "''");
  const psScript = `
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$synth.Volume = 95
$synth.Rate = 0
$synth.Speak('${safeText}')
$synth.Dispose()
`;
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-Command', psScript],
      { timeout: 25000 },
      (err, _stdout, stderr) => {
        if (err) {
          reject(new Error(`SpeechSynthesizer failed: ${err.message} ${stderr || ''}`));
          return;
        }
        resolve();
      }
    );
  });
}

async function main() {
  console.log('\n=== InterviewPilot Real WASAPI Loopback Verification ===\n');

  // 1. Negative Test A: Simulate unavailable WASAPI loopback -> MUST fail explicitly, never use mic
  const negLb = new AudioLoopbackService();
  negLb.configure('python');
  const simRes = await negLb.start({ simulateUnavailable: true, autoRecover: false });
  assert.equal(simRes.active, false, 'Simulated unavailable loopback must NOT be active');
  assert.equal(simRes.backend, 'unavailable', 'Simulated unavailable backend must be unavailable');
  assert.match(simRes.lastError || '', /no mic fallback|unavailable/i);
  await negLb.stop();
  console.log('[PASS] Negative Test A: Simulated unavailability rejected without silent mic fallback.');

  // 2. Enumerate real Windows WASAPI loopback devices
  const lb = new AudioLoopbackService();
  lb.configure('python');
  const devList = await lb.listDevices();
  assert.equal(devList.ok, true, `WASAPI listDevices failed: ${devList.error}`);
  assert.equal(devList.backend, 'wasapi_loopback');
  assert.ok(
    Array.isArray(devList.loopbackDevices) && devList.loopbackDevices.length >= 1,
    'Expected at least one Windows WASAPI loopback playback device'
  );
  console.log(
    `[PASS] Enumerated default WASAPI loopback endpoint: "${devList.defaultLoopbackName}" (index=${devList.defaultLoopbackIndex})`
  );

  // 3. Negative Test B: Attempt to pass a non-loopback microphone device index -> MUST refuse!
  const micDev = devList.devices.find((d) => !d.isLoopback);
  if (micDev) {
    const micRejectLb = new AudioLoopbackService();
    micRejectLb.configure('python');
    const rejStatus = await micRejectLb.start({ deviceIndex: micDev.index, autoRecover: false });
    assert.equal(rejStatus.active, false, 'Channel A must NEVER open a non-loopback microphone index');
    assert.equal(rejStatus.backend, 'unavailable');
    await micRejectLb.stop();
    console.log(
      `[PASS] Negative Test B: Refused non-loopback mic device index ${micDev.index} ("${micDev.name}").`
    );
  }

  // 4. Positive Real Speaker Playback -> WASAPI Loopback Capture (zero microphone opened!)
  const segments = [];
  let vadSpeechCount = 0;
  lb.onVadState = (st) => {
    if (st === 'speech') vadSpeechCount++;
  };
  lb.onSpeechSegment = (wavBuf, meta) => {
    segments.push({ wavBuf, meta });
  };

  const started = await lb.start({
    deviceIndex: null, // Dynamically resolve default playback endpoint
    silenceHangoverSec: 0.7,
    maxSegmentSec: 10.0,
    autoRecover: false,
  });
  assert.equal(started.active, true, `Failed to start real WASAPI loopback: ${started.lastError}`);
  assert.equal(started.channel, 'interviewer_loopback');

  const spokenPhrase =
    'Explain the architecture of OpportunityOS. How does Firebase Authentication verify ID tokens, and how does Vertex AI handle retries?';
  console.log(`[LiveAudio] Playing speech through Windows default playback endpoint...`);
  await new Promise((r) => setTimeout(r, 400));
  await speakSystemPrompt(spokenPhrase);

  // Wait up to 4.5s after TTS finishes for silence hangover segment emission
  const deadline = Date.now() + 4500;
  while (segments.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
  }
  await lb.stop();

  assert.ok(segments.length >= 1, 'Expected at least 1 captured WAV speech segment from speaker playback');
  assert.ok(vadSpeechCount >= 1, 'Expected active speech VAD transitions during playback');

  const first = segments[0];
  assert.equal(first.wavBuf.slice(0, 4).toString('ascii'), 'RIFF', 'Expected valid RIFF WAV header');
  assert.equal(first.wavBuf.slice(8, 12).toString('ascii'), 'WAVE', 'Expected valid WAVE header');
  // Parse WAV sample rate & channels
  const numChannels = first.wavBuf.readUInt16LE(22);
  const sampleRate = first.wavBuf.readUInt32LE(24);
  const bitsPerSample = first.wavBuf.readUInt16LE(34);
  assert.equal(numChannels, 1, 'Expected resampled mono PCM');
  assert.equal(sampleRate, 16000, 'Expected 16kHz PCM');
  assert.equal(bitsPerSample, 16, 'Expected 16-bit PCM');
  assert.ok((first.meta.rmsPeak || 0) > 0.01, `Expected non-silent rmsPeak > 0.01, got ${first.meta.rmsPeak}`);
  assert.ok(first.meta.durationMs >= 1000, `Expected speech duration >= 1000ms, got ${first.meta.durationMs}`);
  assert.ok(first.meta.monotonicEndMs > first.meta.monotonicStartMs, 'Expected valid monotonic range');

  const totalDurMs = segments.reduce((sum, s) => sum + (s.meta.durationMs || 0), 0);
  console.log(
    `[PASS] Captured ${segments.length} WASAPI WAV segment(s) (${totalDurMs}ms total, rmsPeak=${first.meta.rmsPeak}, rate=${sampleRate}Hz, mono=${numChannels}, seq=#${first.meta.segmentSeq}, mono=[${first.meta.monotonicStartMs}..${first.meta.monotonicEndMs}])`
  );

  // 5. Optional Real End-to-End Groq Whisper Verification if local key is configured
  const apiKey = loadLocalGroqKey();
  if (apiKey) {
    const tr = new TranscriptionService();
    tr.configure({ groqApiKey: apiKey, whisperModel: 'whisper-large-v3-turbo' });
    const transcripts = [];
    for (const seg of segments) {
      const res = await tr.transcribe(seg.wavBuf);
      if (res?.text) transcripts.push(res.text);
    }
    const merged = transcripts.join(' ').trim();
    console.log(`[PASS] Real Groq Whisper Transcription (${transcripts.length} segs): "${merged}"`);
    assert.ok(merged.length > 15, 'Expected non-empty real transcription from speaker playback');
  } else {
    console.log('[INFO] No local GROQ_API_KEY configured in shell/.env; skipping live cloud Whisper call.');
  }

  console.log('\n=== Milestone 1 WASAPI Capture Verification PASSED ===\n');
}

main().catch((err) => {
  console.error('\n[FAIL] WASAPI verification failed:', err);
  process.exit(1);
});
