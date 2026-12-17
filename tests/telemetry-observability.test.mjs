import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { TelemetryService } = require('../dist-electron/main/services/telemetryService.js');

test('TelemetryService computes exact percentiles and keeps cloud ASR, local ASR, and LLM latencies separate', () => {
  const telemetry = new TelemetryService();

  const empty = telemetry.getSnapshot();
  assert.equal(empty.latencies.asrCloud.count, 0);
  assert.equal(empty.latencies.asrCloud.p50Ms, 0);
  assert.equal(empty.latencies.asrCloud.p95Ms, 0);
  assert.equal(empty.latencies.asrLocal.count, 0);
  assert.equal(empty.latencies.llmTotal.count, 0);
  assert.equal(empty.acceptanceChecks.asrP95Under3000ms, true);
  assert.equal(empty.acceptanceChecks.zeroFailedChunks, true);

  // Record 20 cloud ASR latencies: 100, 200, ..., 2000
  for (let i = 1; i <= 20; i++) {
    telemetry.recordAsr('cloud', 'interviewer_loopback', i * 100, true);
  }
  // Record 5 local ASR latencies: 300, 400, 500, 600, 700
  for (const ms of [700, 300, 500, 400, 600]) {
    telemetry.recordAsr('local', 'microphone', ms, true);
  }
  // Record 4 LLM generation latencies
  for (const ms of [1200, 1500, 1800, 2500]) {
    telemetry.recordLlmLatency(ms);
  }

  const snap = telemetry.getSnapshot();

  assert.equal(snap.latencies.asrCloud.count, 20);
  assert.equal(snap.latencies.asrCloud.avgMs, 1050);
  assert.equal(snap.latencies.asrCloud.p50Ms, 1000);
  assert.equal(snap.latencies.asrCloud.p95Ms, 1900);
  assert.equal(snap.latencies.asrCloud.maxMs, 2000);

  assert.equal(snap.latencies.asrLocal.count, 5);
  assert.equal(snap.latencies.asrLocal.avgMs, 500);
  assert.equal(snap.latencies.asrLocal.p50Ms, 500);
  assert.equal(snap.latencies.asrLocal.p95Ms, 700);
  assert.equal(snap.latencies.asrLocal.maxMs, 700);

  assert.equal(snap.latencies.llmTotal.count, 4);
  assert.equal(snap.latencies.llmTotal.avgMs, 1750);
  assert.equal(snap.latencies.llmTotal.p50Ms, 1500);
  assert.equal(snap.latencies.llmTotal.p95Ms, 2500);
  assert.equal(snap.latencies.llmTotal.maxMs, 2500);

  assert.equal(snap.channels.interviewer_loopback.chunksReceived, 20);
  assert.equal(snap.channels.microphone.chunksReceived, 5);
  assert.equal(snap.acceptanceChecks.asrP95Under3000ms, true);
  assert.equal(snap.acceptanceChecks.zeroFailedChunks, true);
  assert.ok(snap.memoryRssMb > 0);
});

test('TelemetryService tracks channels, speaker attribution, echo suppression, turns, acceptance gates, and reset', () => {
  const telemetry = new TelemetryService();

  telemetry.recordDecision('interviewer_loopback', { speaker: 'INTERVIEWER' });
  telemetry.recordDecision('microphone', { speaker: 'SYSTEM_AUDIO', isAcousticEcho: true });
  telemetry.recordDecision('microphone', { speaker: 'CANDIDATE' });
  telemetry.recordDecision('microphone', { speaker: 'UNCERTAIN', isBackchannel: true });

  telemetry.recordTurnFinalized('question', false);
  telemetry.recordTurnFinalized('question', true);
  telemetry.recordTurnFinalized('candidate');

  // Inject one failed mic chunk and a >3000ms p95 cloud ASR latency
  telemetry.recordAsr('cloud', 'microphone', 3200, true);
  telemetry.recordAsr('cloud', 'microphone', 0, false);

  const snap = telemetry.getSnapshot();
  assert.deepEqual(snap.speakers, {
    INTERVIEWER: 1,
    CANDIDATE: 1,
    SYSTEM_AUDIO: 1,
    UNCERTAIN: 1,
  });
  assert.equal(snap.channels.microphone.chunksReceived, 2);
  assert.equal(snap.channels.microphone.chunksFailed, 1);
  assert.equal(snap.channels.microphone.echoSuppressed, 1);
  assert.equal(snap.turns.questionsFinalized, 2);
  assert.equal(snap.turns.candidateAnswersFinalized, 1);
  assert.equal(snap.turns.bargeIns, 1);
  assert.equal(snap.turns.backchannelsIgnored, 1);
  assert.equal(snap.acceptanceChecks.asrP95Under3000ms, false);
  assert.equal(snap.acceptanceChecks.zeroFailedChunks, false);

  telemetry.reset();
  const afterReset = telemetry.getSnapshot();
  assert.equal(afterReset.latencies.asrCloud.count, 0);
  assert.equal(afterReset.channels.microphone.chunksReceived, 0);
  assert.equal(afterReset.channels.microphone.chunksFailed, 0);
  assert.equal(afterReset.turns.questionsFinalized, 0);
  assert.equal(afterReset.acceptanceChecks.asrP95Under3000ms, true);
  assert.equal(afterReset.acceptanceChecks.zeroFailedChunks, true);
});

test('TelemetryService enforces bounded rolling window (500 samples capped at 200)', () => {
  const telemetry = new TelemetryService({ maxSamples: 200 });

  // Push 300 slow samples (4500ms) followed by 200 fast samples (250ms)
  for (let i = 0; i < 300; i++) {
    telemetry.recordAsr('cloud', 'interviewer_loopback', 4500, true);
  }
  for (let i = 0; i < 200; i++) {
    telemetry.recordAsr('local', 'microphone', 4200, true);
  }
  for (let i = 0; i < 200; i++) {
    telemetry.recordAsr('cloud', 'interviewer_loopback', 250, true);
    telemetry.recordAsr('local', 'microphone', 310, true);
    telemetry.recordLlmLatency(900);
  }

  const snap = telemetry.getSnapshot();
  assert.equal(snap.latencies.asrCloud.count, 200);
  assert.equal(snap.latencies.asrCloud.maxMs, 250);
  assert.equal(snap.latencies.asrCloud.p95Ms, 250);

  assert.equal(snap.latencies.asrLocal.count, 200);
  assert.equal(snap.latencies.asrLocal.maxMs, 310);

  assert.equal(snap.latencies.llmTotal.count, 200);
  assert.equal(snap.latencies.llmTotal.avgMs, 900);
  assert.equal(snap.acceptanceChecks.asrP95Under3000ms, true);
});
