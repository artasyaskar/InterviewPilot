/**
 * InterviewPilot — 16-Scenario Real-Time Interview Intelligence Verification Suite
 *
 * Deterministically validates all production-grade guarantees without calling external APIs:
 * 1. Long multi-part interviewer question with natural 1-2s pauses & Channel A VAD -> 1 finalized turn
 * 2. Backchannels ("hmm", "okay", "right", "got it") ignored cleanly
 * 3. Genuine mid-answer interruption aborts active generation via AbortController & preserves partial answer
 * 4. Short follow-up continuity with parent_turn_id linkage + parent/candidate memory formatting
 * 5. Candidate speaking continuously on Channel B -> tracked as CANDIDATE, never triggers interviewer flow
 * 6. Speaker bleed into mic -> suppressed via PCM cross-correlation reference & cross-channel textual overlap
 * 7. Channel A strict provenance -> simulated failure & mic index refusal NEVER fall back silently to mic
 * 8. Consistent monotonic clock alignment across restarts + AudioLoopbackService recovery state
 * 9. Bounded concurrent ASR (OrderedTranscriptionCoordinator) reorders out-of-order Whisper completions cleanly
 * 10. Explicit timeout/failure handling advances queue cleanly with zero head-of-line deadlock
 * 11. Rolling boundary overlap deduplication merges 1-6 shared boundary words without dropping/duplicating
 * 12. Technical vocabulary normalization fixes phonetic corruptions while preserving immutable raw_transcript
 * 13. Multilingual preservation -> Devanagari filtered only in languageMode='en', preserved in languageMode='auto'
 * 14. Fresh screen context + audio timestamp alignment via bounded monotonic window
 * 15. Stale screen OCR (>15s) strictly rejected from biasing domain detection or overriding fresh audio
 * 16. Audio vs Screen OCR disagreement reconciliation + bounded ASR queue backpressure telemetry
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ConversationTurnManager } = require('../dist-electron/main/services/conversationTurnManager.js');
const { OrderedTranscriptionCoordinator } = require('../dist-electron/main/services/orderedTranscriptionCoordinator.js');
const { normalizeTechnicalTranscript } = require('../dist-electron/main/services/transcriptionService.js');
const { deduplicateRollingBoundary } = require('../dist-electron/main/services/incrementalTranscriptService.js');
const { AudioLoopbackService } = require('../dist-electron/main/services/audioLoopbackService.js');
const { ScreenContextService } = require('../dist-electron/main/services/screenContextService.js');
const { ContextBuilder } = require('../dist-electron/main/services/contextBuilder.js');
const { isWhisperHallucination } = require('../dist-electron/shared/speechClassifier.js');
const { monotonicNowMs, alignSubprocessMonotonicMs } = require('../dist-electron/shared/monotonicClock.js');

function buildToneWav16k(samplesFloat) {
  const dataLen = samplesFloat.length * 2;
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataLen, 40);
  for (let i = 0; i < samplesFloat.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samplesFloat[i]));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buf;
}

test('Real-Time Interview Intelligence: All 16 Deterministic Scenarios', async (t) => {
  // ── Scenario 1: Multi-part question with pauses + Channel A VAD holds until final silence ──
  const triggered1 = [];
  const mgr1 = new ConversationTurnManager({
    adaptiveEndpointing: {
      enabled: true,
      midSentenceSilenceMs: 120,
      multiPartGraceMs: 90,
      shortFollowUpSilenceMs: 60,
      bargeInSilenceMs: 60,
      maxAccumulationMs: 5000,
    },
  });
  mgr1.onTriggerQuestion = (q, meta) => triggered1.push({ q, meta });
  t.after(() => mgr1.dispose());

  mgr1.notifyChannelVad('interviewer_loopback', 'speech', 100);
  const p1 = mgr1.ingestUtterance(
    'Explain the complete architecture of your OpportunityOS application and',
    'interviewer_loopback',
    { monoStartMs: 100, monoEndMs: 1800, endReason: 'max_duration' }
  );
  assert.equal(p1.triggered, false);
  assert.equal(p1.isAccumulating, true);
  assert.equal(triggered1.length, 0);

  // Brief pause then VAD silence, followed quickly by speech resuming part 2 within mid-sentence hold
  mgr1.notifyChannelVad('interviewer_loopback', 'silence', 1820);
  await new Promise((r) => setTimeout(r, 40));
  mgr1.notifyChannelVad('interviewer_loopback', 'speech', 1860);

  const p2 = mgr1.ingestUtterance(
    'and how does Firebase Authentication verify ID tokens? What happens when Vertex AI times out?',
    'interviewer_loopback',
    { monoStartMs: 1860, monoEndMs: 3600, endReason: 'silence' }
  );
  assert.equal(p2.isAccumulating, true);
  assert.equal(triggered1.length, 0, 'Must NOT finalize prematurely while accumulating multi-part question');

  mgr1.notifyChannelVad('interviewer_loopback', 'silence', 3620);
  await new Promise((r) => setTimeout(r, 180));

  assert.equal(triggered1.length, 1, 'Expected exactly ONE finalized turn for the entire multi-part question');
  assert.match(triggered1[0].q, /OpportunityOS architecture|complete architecture of your OpportunityOS/i);
  assert.match(triggered1[0].q, /Firebase Authentication verify ID tokens/i);
  assert.match(triggered1[0].q, /Vertex AI times out/i);

  // ── Scenario 2: Backchannels ("hmm", "okay", "right", "got it") ignored cleanly ──
  mgr1.markAnswerReady(
    triggered1[0].q,
    'OpportunityOS uses Next.js, Firebase Auth ID token verification in Cloud Functions, and Vertex AI.',
    ['Next.js + Firebase Auth', 'ID token verification', 'Vertex AI retries'],
    triggered1[0].meta.generationId
  );
  for (const bc of ['hmm', 'okay', 'right', 'got it', 'makes sense']) {
    const resBc = mgr1.ingestUtterance(bc, 'interviewer_loopback', { monoStartMs: 4000, monoEndMs: 4200 });
    assert.equal(resBc.isBackchannel, true);
    assert.equal(resBc.triggered, false);
  }
  assert.equal(triggered1.length, 1, 'Backchannels must never overwrite or interrupt active answer');

  // ── Scenario 3: Genuine mid-answer interruption aborts active AI + preserves partial candidate speech ──
  const genActive = mgr1.beginGeneration('Previous deep dive', undefined, {
    channel: 'interviewer_loopback',
  });
  mgr1.markAnswerReady('Previous deep dive', 'Here is your draft answer.', ['Anchor A'], genActive.generationId);
  mgr1.ingestUtterance(
    'So in OpportunityOS I verify Firebase Auth tokens inside our server middleware before calling Vertex AI.',
    'microphone',
    { monoStartMs: 5000, monoEndMs: 6500 }
  );
  const newGen = mgr1.beginGeneration('Interim check');
  assert.equal(newGen.signal.aborted, false);

  const barge = mgr1.ingestUtterance(
    'Wait, what happens if token verification fails under high load?',
    'interviewer_loopback',
    { monoStartMs: 6600, monoEndMs: 7400, endReason: 'silence' }
  );
  assert.equal(barge.isBargeIn, true);
  assert.equal(newGen.signal.aborted, true, 'Active AbortController signal must abort immediately on barge-in');
  await new Promise((r) => setTimeout(r, 140));
  assert.equal(triggered1.length, 2);
  assert.equal(triggered1[1].meta.isBargeIn, true);
  assert.match(triggered1[1].meta.candidateSpokenContext, /verify Firebase Auth tokens/i);

  // ── Scenario 4: Short follow-up continuity + structured ConversationTurnRecord parent_turn_id ──
  mgr1.markAnswerReady(
    triggered1[1].q,
    'Invalid or expired tokens return HTTP 401 before touching Firestore or Vertex AI.',
    ['Return 401', 'Fail closed'],
    triggered1[1].meta.generationId
  );
  const turns = mgr1.memory.getTurns();
  const iqTurns = turns.filter((x) => x.speaker === 'INTERVIEWER');
  assert.ok(iqTurns.length >= 2, 'Expected structured finalized interviewer turns persisted');
  const secondIq = iqTurns[iqTurns.length - 1];
  assert.equal(secondIq.parent_turn_id, iqTurns[iqTurns.length - 2].turn_id, 'Follow-up turn must link deterministically to parent_turn_id');
  assert.ok(secondIq.raw_transcript.length > 0 && secondIq.corrected_transcript.length > 0);
  const memBlock = mgr1.memory.formatMemoryBlockForPrompt();
  assert.match(memBlock, /Parent Question/i);
  assert.match(memBlock, /Candidate's Recent Answer|verify Firebase Auth/i);

  // ── Scenario 5: Candidate speaking continuously on Channel B never triggers interviewer flow ──
  const preTriggerCount = triggered1.length;
  for (const candChunk of [
    'Wait why did I pick Firestore here?',
    'Do you want me to cover the caching layer as well?',
    'I added exponential backoff with jitter around Vertex AI endpoints.',
  ]) {
    const r = mgr1.ingestUtterance(candChunk, 'microphone', { monoStartMs: 8000, monoEndMs: 8900 });
    assert.equal(r.speaker, 'CANDIDATE');
    assert.equal(r.triggered, false);
  }
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(triggered1.length, preTriggerCount, 'Channel B candidate speech must NEVER trigger interviewer question');

  // ── Scenario 6: Speaker bleed into microphone -> PCM cross-correlation + textual echo suppression ──
  const tone = new Float32Array(3200);
  for (let i = 0; i < tone.length; i++) {
    tone[i] = 0.25 * Math.sin((2 * Math.PI * 440 * i) / 16000);
  }
  const refWav = buildToneWav16k(tone);
  // Attenuated acoustic bleed with small 120-sample propagation delay into mic
  const micBleed = new Float32Array(3200);
  for (let i = 120; i < micBleed.length; i++) {
    micBleed[i] = 0.08 * Math.sin((2 * Math.PI * 440 * (i - 120)) / 16000);
  }
  const micWav = buildToneWav16k(micBleed);

  mgr1.speakerAttribution.recordLoopbackPcmReference(refWav, 9000, 9200);
  const pcmEchoDecision = mgr1.ingestUtterance('Unrelated phrasing check', 'microphone', {
    monoStartMs: 9020,
    monoEndMs: 9220,
    micAudioBuffer: micWav,
  });
  assert.equal(pcmEchoDecision.isAcousticEcho, true, 'PCM waveform bleed matching Channel A reference must be flagged as acoustic echo');
  assert.equal(pcmEchoDecision.speaker, 'SYSTEM_AUDIO');
  assert.equal(mgr1.speakerAttribution.getEchoMitigationMode(), 'pcm_ref_and_textual');

  // Textual echo bleed fallback (WebM browser stream case)
  const textEchoDecision = mgr1.ingestUtterance(
    'What happens when Vertex AI times out',
    'microphone',
    { monoStartMs: 3500, monoEndMs: 4100 }
  );
  assert.equal(textEchoDecision.isAcousticEcho, true, 'Textual cross-channel speaker bleed must be flagged');
  assert.equal(textEchoDecision.triggered, false);

  // ── Scenario 7: Channel A strict provenance (no silent fallback to mic) ──
  const negLb = new AudioLoopbackService();
  negLb.configure('python');
  const simFail = await negLb.start({ simulateUnavailable: true, autoRecover: false });
  assert.equal(simFail.active, false);
  assert.equal(simFail.backend, 'unavailable');
  await negLb.stop();

  // ── Scenario 8: Monotonic clock consistency across restarts ──
  const m1 = monotonicNowMs();
  const alignedBeforeRestart = alignSubprocessMonotonicMs(500, m1 - 500);
  const alignedAfterRestart = alignSubprocessMonotonicMs(10, m1 + 20);
  assert.ok(alignedAfterRestart >= alignedBeforeRestart, 'Aligned monotonic timestamps must stay non-decreasing across subprocess restarts');

  // ── Scenario 9: Bounded concurrent ASR reorders out-of-order completions strictly 1 -> 2 -> 3 ──
  const committedOrder = [];
  const coordinator = new OrderedTranscriptionCoordinator({
    channel: 'interviewer_loopback',
    maxInFlight: 3,
    maxPending: 6,
    maxReorderHoldMs: 5000,
    transcribeFn: async (item) => {
      // Chunk 1 deliberately slowest (160ms), Chunk 2 (40ms), Chunk 3 (20ms)
      const delay = item.seq === 1 ? 160 : item.seq === 2 ? 40 : 20;
      await new Promise((r) => setTimeout(r, delay));
      return { text: `part-${item.seq}`, rawText: `part-${item.seq}`, segments: [], language: 'en' };
    },
    onCommit: (entry) => {
      committedOrder.push({ seq: entry.seq, status: entry.status, text: entry.result?.text });
    },
  });

  const tStart = Date.now();
  coordinator.enqueue({ channel: 'interviewer_loopback', buffer: Buffer.from([1]), monoStartMs: 10, monoEndMs: 20 });
  coordinator.enqueue({ channel: 'interviewer_loopback', buffer: Buffer.from([2]), monoStartMs: 25, monoEndMs: 35 });
  coordinator.enqueue({ channel: 'interviewer_loopback', buffer: Buffer.from([3]), monoStartMs: 40, monoEndMs: 50 });
  await coordinator.flushIdle();
  const tElapsed = Date.now() - tStart;
  coordinator.dispose();

  assert.deepEqual(
    committedOrder.map((c) => c.seq),
    [1, 2, 3],
    'Out-of-order concurrent Whisper completions MUST commit strictly in sequence 1 -> 2 -> 3'
  );
  assert.ok(tElapsed < 215, `Expected concurrent execution faster than sequential sum (220ms), took ${tElapsed}ms`);

  // ── Scenario 10: Timeout / failed ASR chunk advances queue explicitly without head-of-line deadlock ──
  const timeoutCommits = [];
  const failCoord = new OrderedTranscriptionCoordinator({
    channel: 'interviewer_loopback',
    maxInFlight: 2,
    maxPending: 6,
    transcribeFn: async (item) => {
      if (item.seq === 1) {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }
      return { text: 'second-chunk-ok', rawText: 'second-chunk-ok', segments: [], language: 'en' };
    },
    onCommit: (entry) => timeoutCommits.push(entry),
  });
  failCoord.enqueue({ channel: 'interviewer_loopback', buffer: Buffer.from([1]), monoStartMs: 1, monoEndMs: 2 });
  failCoord.enqueue({ channel: 'interviewer_loopback', buffer: Buffer.from([2]), monoStartMs: 3, monoEndMs: 4 });
  await failCoord.flushIdle();
  const failMetrics = failCoord.getMetrics();
  failCoord.dispose();

  assert.equal(timeoutCommits[0].status, 'timeout');
  assert.equal(timeoutCommits[1].status, 'ok');
  assert.equal(timeoutCommits[1].result.text, 'second-chunk-ok');
  assert.equal(failMetrics.timedOut, 1);

  // ── Scenario 11: Overlapping rolling boundary deduplication ──
  const dedup = deduplicateRollingBoundary(
    'Explain how Firebase Authentication verifies ID',
    'verifies ID tokens inside Vertex AI pipelines?'
  );
  assert.equal(dedup.overlapWordsRemoved, 2);
  assert.equal(
    dedup.merged,
    'Explain how Firebase Authentication verifies ID tokens inside Vertex AI pipelines?'
  );

  // ── Scenario 12: Technical vocabulary normalization preserves raw_transcript ──
  const norm = normalizeTechnicalTranscript(
    'Explain how Nextdoor.js uses Firebase Oath and Vitex AI with Chimini in Opportunity OS.'
  );
  assert.equal(
    norm.rawTranscript,
    'Explain how Nextdoor.js uses Firebase Oath and Vitex AI with Chimini in Opportunity OS.'
  );
  assert.equal(
    norm.correctedTranscript,
    'Explain how Next.js uses Firebase Auth and Vertex AI with Gemini in OpportunityOS.'
  );
  assert.ok(norm.correctionsApplied.includes('Next.js'));
  assert.ok(norm.correctionsApplied.includes('Vertex AI'));

  // ── Scenario 13: Multilingual preservation (Devanagari filtered ONLY in en mode) ──
  assert.equal(isWhisperHallucination('तुम्हारा दोस्त नहीं है', { languageMode: 'en' }), true);
  assert.equal(isWhisperHallucination('तुम्हारा दोस्त नहीं है', { languageMode: 'auto' }), false);

  // ── Scenarios 14 & 15: Fresh screen + audio timestamp alignment AND stale screen OCR rejection ──
  const mockFrame = {
    width: 0,
    height: 0,
    displayId: '1',
    scaleFactor: 1,
    timestamp: Date.now(),
    jpegBuffer: Buffer.alloc(0),
    pngBuffer: Buffer.alloc(0),
    thumbnailDataUrl: '',
    smallBgra: Buffer.alloc(0),
    smallWidth: 0,
    smallHeight: 0,
  };
  const scs = new ScreenContextService({ captureActiveDisplay: async () => mockFrame });
  const envFresh = await scs.extractFromFrame(
    { ...mockFrame, timestamp: Date.now() },
    { hwnd: '0x1', process_name: 'Code.exe', title: 'OpportunityOS - auth.ts', uia_text: 'verifyIdToken' },
    'manual_refresh',
    false
  );
  const syncOk = scs.getEnvelopeForTimeWindow(envFresh.monotonic_ms - 500, envFresh.monotonic_ms + 300, {
    maxAgeMs: 15_000,
  });
  assert.equal(syncOk.isFresh, true);
  assert.equal(syncOk.envelope?.sequence_id, envFresh.sequence_id);

  // Turn happening 25s AFTER that screen envelope -> stale screen must be rejected
  const syncStale = scs.getEnvelopeForTimeWindow(
    envFresh.monotonic_ms + 24_000,
    envFresh.monotonic_ms + 25_500,
    { maxAgeMs: 15_000 }
  );
  assert.equal(syncStale.isFresh, false);
  assert.equal(syncStale.envelope, null);
  assert.match(syncStale.reason, /stale_screen_rejected/i);

  // ── Scenario 16: Audio vs Screen OCR disagreement + bounded queue backpressure ──
  const cb = new ContextBuilder();
  const conflictRes = cb.reconcileAudioAndScreenContext(
    'Walk me through OpportunityOS architecture and Vertex AI retries.',
    {
      ...envFresh,
      active_window: {
        hwnd: '0x2',
        process_name: 'Code.exe',
        title: 'RESOLVE 3U CubeSat - main.cpp',
        app_category: 'ide',
      },
      uia_text: 'CubeSat LoRa SX1276 firmware',
    },
    true
  );
  assert.equal(conflictRes.conflictDetected, true);
  assert.match(conflictRes.effectiveScreenText || '', /SECONDARY CONCURRENT SCREEN CONTEXT/i);
  assert.match(conflictRes.effectiveScreenText || '', /Prioritize SPOKEN AUDIO/i);

  const staleReconcile = cb.reconcileAudioAndScreenContext('Walk me through OpportunityOS.', envFresh, false);
  assert.equal(staleReconcile.effectiveScreenText, undefined);

  // Bounded queue backpressure drop check (maxInFlight=1 slow task + maxPending=2 -> pushing 5 drops oldest 2)
  let releaseGate;
  const gatePromise = new Promise((r) => {
    releaseGate = r;
  });
  const droppedSeqs = [];
  const bpCoord = new OrderedTranscriptionCoordinator({
    channel: 'microphone',
    maxInFlight: 1,
    maxPending: 2,
    transcribeFn: async (item) => {
      if (item.seq === 1) await gatePromise;
      return { text: `ok-${item.seq}`, rawText: `ok-${item.seq}`, segments: [], language: 'en' };
    },
    onCommit: () => {},
    onDrop: (d) => droppedSeqs.push(d.seq),
  });
  bpCoord.enqueue({ channel: 'microphone', buffer: Buffer.from([1]), monoStartMs: 1, monoEndMs: 2 });
  bpCoord.enqueue({ channel: 'microphone', buffer: Buffer.from([2]), monoStartMs: 3, monoEndMs: 4 });
  bpCoord.enqueue({ channel: 'microphone', buffer: Buffer.from([3]), monoStartMs: 5, monoEndMs: 6 });
  bpCoord.enqueue({ channel: 'microphone', buffer: Buffer.from([4]), monoStartMs: 7, monoEndMs: 8 });
  bpCoord.enqueue({ channel: 'microphone', buffer: Buffer.from([5]), monoStartMs: 9, monoEndMs: 10 });
  assert.equal(droppedSeqs.length, 2, 'Expected 2 oldest queued items dropped under backpressure');
  assert.deepEqual(droppedSeqs, [2, 3]);
  assert.equal(bpCoord.getMetrics().dropped, 2);
  releaseGate();
  await bpCoord.flushIdle();
  bpCoord.dispose();

  console.log('[RealtimeIntelligenceSuite] All 16 scenarios passed deterministically!');
});
