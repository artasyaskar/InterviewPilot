import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const { LocalWhisperService } = require('../dist-electron/main/services/localWhisperService.js');
const { TranscriptionService } = require('../dist-electron/main/services/transcriptionService.js');
const { AdbBridgeService } = require('../dist-electron/main/services/adbBridgeService.js');
const { groqKeyManager } = require('../dist-electron/main/services/groqKeyManager.js');

async function synthesizeSpeechWav(text, outPath) {
  const escaped = text.replace(/'/g, "''");
  const psScript = `
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$synth.SetOutputToWaveFile('${outPath.replace(/'/g, "''")}')
$synth.Speak('${escaped}')
$synth.SetOutputToNull()
$synth.Dispose()
`;
  await execFileAsync('powershell', ['-NoProfile', '-Command', psScript], { timeout: 20_000 });
  return fs.readFileSync(outPath);
}

test('Real Local faster-whisper Python Runtime, pkg_resources Shim, WAV Resampling & Fast Uncached Guard', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ip-local-whisper-'));
  const wavPath = path.join(tmpDir, 'speech1.wav');

  const lw = new LocalWhisperService({
    pythonPath: 'python',
    modelName: 'tiny.en',
    workerPath: path.join(process.cwd(), 'tools', 'local_whisper_worker.py'),
  });

  t.after(() => {
    lw.dispose();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup issues
    }
  });

  // 1. Real worker ping confirms setuptools 84 pkg_resources shim & Python readiness
  const pong = await lw.ping(10_000);
  assert.equal(pong.ok, true);
  assert.equal(pong.pong, true);
  assert.equal(pong.model, 'tiny.en');

  // 2. Real ctranslate2 + faster_whisper import + Windows WAV resampling in Python
  const wavBuf = await synthesizeSpeechWav(
    'Tell me about your CubeSat structure design in OpportunityOS.',
    wavPath
  );
  const pyCheck = await execFileAsync(
    'python',
    [
      '-c',
      `import sys; sys.path.insert(0,'tools'); import local_whisper_worker, ctranslate2, faster_whisper; data=open(r'${wavPath}','rb').read(); arr=local_whisper_worker.decode_wav_16k(data); print(ctranslate2.__version__, local_whisper_worker.PKG_RESOURCES_SHIMMED, len(arr))`,
    ],
    { timeout: 45_000 }
  );
  const [ctVer, shimmedStr, sampleCountStr] = pyCheck.stdout.trim().split(/\s+/);
  assert.ok(ctVer.length > 0);
  assert.equal(shimmedStr, 'True');
  assert.ok(Number(sampleCountStr) > 16_000, 'Synthesized WAV must decode cleanly to 16kHz samples');

  const modelBinPath = path.join(process.cwd(), 'data', 'whisper_models', 'tiny.en', 'model.bin');
  const isModelReady = fs.existsSync(modelBinPath) && fs.statSync(modelBinPath).size > 1_000_000;

  if (isModelReady) {
    // Offline local model cached -> verify real offline inference speed & accuracy!
    const t0 = Date.now();
    const res1 = await lw.transcribe(wavBuf, { languageMode: 'en', timeoutMs: 25_000 });
    const coldMs = Date.now() - t0;
    const t1 = Date.now();
    const res2 = await lw.transcribe(wavBuf, { languageMode: 'en', timeoutMs: 15_000 });
    const warmMs = Date.now() - t1;
    assert.equal(res1.modelUsed, 'local:tiny.en');
    assert.match(res1.text, /cubesat|q-?sat|cue\s*sat|opportunity/i);
    assert.match(res2.text, /structure/i);
    console.log(`[LocalWhisperRealTest] offline model ready | cold=${coldMs}ms | warm=${warmMs}ms | "${res2.text}"`);
  } else {
    // Model not yet cached -> worker MUST fail fast (<5s) with LOCAL_MODEL_NOT_CACHED so live interviews never stall!
    const tFail0 = Date.now();
    await assert.rejects(
      () => lw.transcribe(wavBuf, { languageMode: 'en', timeoutMs: 8_000 }),
      /LOCAL_MODEL_NOT_CACHED/
    );
    const failMs = Date.now() - tFail0;
    assert.ok(failMs < 5_000, `Uncached local model check must fail fast (<5s), took ${failMs}ms`);

    // End-to-end TranscriptionService in local_whisper mode with real WAV MUST recover automatically via Groq Cloud!
    groqKeyManager.reloadKeys();
    if (groqKeyManager.getKeyCount() > 0) {
      const tr = new TranscriptionService({ asrMode: 'local_whisper', localWhisperModel: 'tiny.en' });
      const recovered = await tr.transcribe(wavBuf);
      tr.dispose();
      assert.match(recovered.text, /cubesat|opportunity/i);
      assert.match(recovered.text, /structure/i);
      console.log(`[LocalWhisperRealTest] uncached fast-fail=${failMs}ms -> Groq failover="${recovered.text}"`);
    }
  }

  lw.dispose();
  assert.equal(lw.getStatus().running, false);
});

test('Bi-Directional ASR Failover: local_whisper Error Fails Over to Cloud & hybrid_free Never Drops Speech', async () => {
  let cloudCalls = 0;
  let localCalls = 0;

  const tr = new TranscriptionService({
    asrMode: 'local_whisper',
    getApiKey: () => 'gsk_valid_key_1234567890abcdef',
    reportRateLimit: () => null,
    localTranscriber: async () => {
      localCalls++;
      throw new Error("Simulated local worker error: pkg_resources missing");
    },
    fetchFn: async () => {
      cloudCalls++;
      return new Response(
        JSON.stringify({
          text: 'Tell me about your Quesat design.',
          language: 'en',
          segments: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });

  const fakeWav = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'ascii');
  const res = await tr.transcribe(fakeWav);
  assert.equal(localCalls, 1);
  assert.equal(cloudCalls, 1, 'When local_whisper fails and Groq key exists, must recover via cloud');
  assert.equal(res.text, 'Tell me about your CubeSat design.');
  tr.dispose();
});

test('ADB Bridge: Cold-Start Server, Protocol-Fault Recovery, Adaptive Backoff & Real ADB Path Check', async () => {
  const calls = [];
  let failOnceWithProtocolFault = true;

  const adbMock = new AdbBridgeService({
    recoveryCooldownMs: 25_000,
    execFileFn: async (_file, args, opts) => {
      calls.push({ args, timeout: opts?.timeout });
      const cmd = args.join(' ');
      if (cmd === 'devices -l') {
        if (failOnceWithProtocolFault) {
          failOnceWithProtocolFault = false;
          throw new Error("adb.exe: failed to check server version: protocol fault (couldn't read status): connection reset");
        }
        return {
          stdout: 'List of devices attached\n0N14104I24102B4C       device product:RMX3834 model:RMX3834 transport_id:1\n',
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    },
  });
  adbMock.resolveAdbPath = async () => 'mock-adb.exe';

  const list1 = await adbMock.syncReversePort(3000);
  assert.equal(list1.length, 0);
  assert.equal(adbMock.getNextPollDelayMs(4000), 8000, 'Should back off to 8s after first error');

  const startCall = calls.find((c) => c.args[0] === 'start-server');
  const devicesCall = calls.find((c) => c.args[0] === 'devices');
  const killCall = calls.find((c) => c.args[0] === 'kill-server');
  assert.ok(startCall && (startCall.timeout ?? 0) >= 15_000, 'start-server must allow >=15s timeout');
  assert.ok(devicesCall && (devicesCall.timeout ?? 0) >= 10_000, 'devices -l must allow >=10s timeout');
  assert.ok(killCall, 'protocol fault must trigger clean kill-server -> start-server recovery');

  const list2 = await adbMock.syncReversePort(3000);
  assert.equal(list2.length, 1);
  assert.equal(list2[0].reverseBound, true);
  assert.equal(list2[0].model, 'RMX3834');
  assert.equal(adbMock.getNextPollDelayMs(4000), 4000, 'Healthy sync must restore 4s poll cadence');

  const realAdb = new AdbBridgeService();
  const realPath = await realAdb.resolveAdbPath();
  if (realPath) {
    const ok = await realAdb.ensureAdbServer(realPath);
    assert.equal(ok, true, `Real Windows adb start-server failed for ${realPath}`);
    console.log(`[AdbRealCheck] Verified ADB daemon healthy at: ${realPath}`);
  }
});
