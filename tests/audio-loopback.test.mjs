import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { AudioLoopbackService } = require('../dist-electron/main/services/audioLoopbackService.js');
const { TranscriptionService } = require('../dist-electron/main/services/transcriptionService.js');

test('Audio Pipeline: Windows WASAPI Loopback Enumeration, Lifecycle & Dual Whisper Failover', async (t) => {
  const lb = new AudioLoopbackService();
  lb.configure('python');

  t.after(async () => {
    await lb.stop();
  });

  // 1. Enumerate real Windows audio devices
  const devResult = await lb.listDevices();
  assert.equal(devResult.ok, true, `Expected loopback device enumeration ok, got ${devResult.error}`);
  assert.equal(devResult.backend, 'wasapi_loopback', 'Expected PyAudioWPatch wasapi_loopback backend');
  assert.ok(devResult.devices.some((d) => d.isLoopback), 'Expected at least one WASAPI loopback output device');
  console.log(`[AudioTest] WASAPI Default Loopback: "${devResult.defaultLoopbackName}" (index=${devResult.defaultLoopbackIndex})`);

  // 2. Start -> 1.5s active -> Clean Stop lifecycle
  const started = await lb.start(devResult.defaultLoopbackIndex);
  assert.equal(started.active, true, `Loopback failed to start: ${started.lastError}`);
  assert.equal(started.channel, 'interviewer_loopback');
  await new Promise((r) => setTimeout(r, 1500));
  const stopped = await lb.stop();
  assert.equal(stopped.active, false);

  // 3. Container format detection (WAV RIFF vs WebM)
  const fakeWav = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'ascii');
  const fakeWebm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  assert.equal(TranscriptionService.detectAudioFormat(fakeWav).mimeType, 'audio/wav');
  assert.equal(TranscriptionService.detectAudioFormat(fakeWebm).mimeType, 'audio/webm');

  // 4. Dual-model failover (whisper-large-v3-turbo 429 -> whisper-large-v3 200 OK)
  const modelsTried = [];
  const tr = new TranscriptionService({
    getApiKey: () => 'gsk_fake_test_key_1234567890abcdef',
    reportRateLimit: () => null,
    fetchFn: async (_url, init) => {
      const bodyStr = Buffer.isBuffer(init.body) ? init.body.toString('latin1') : String(init.body);
      const match = bodyStr.match(/name="model"\r\n\r\n([^\r\n]+)/);
      const model = match ? match[1] : 'unknown';
      modelsTried.push(model);
      if (modelsTried.length === 1) {
        return new Response('Rate Limit', { status: 429 });
      }
      return new Response(JSON.stringify({ text: 'Explain OpportunityOS architecture.', language: 'en', segments: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  const trRes = await tr.transcribe(fakeWav);
  assert.deepEqual(modelsTried, ['whisper-large-v3-turbo', 'whisper-large-v3']);
  assert.equal(trRes.modelUsed, 'whisper-large-v3');
  assert.equal(trRes.text, 'Explain OpportunityOS architecture.');
  console.log(`[AudioTest] Dual-model Whisper failover verified: ${modelsTried.join(' -> ')}`);
});
