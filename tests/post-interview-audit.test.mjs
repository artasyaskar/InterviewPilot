/**
 * InterviewPilot — Post-Interview Reliability Audit & Humanized Tone Regression Suite
 *
 * Reproduces exact real-world failures observed during live ChatGPT Voice interviews:
 * 1. Interviewer audio captured simultaneously on WASAPI loopback + room-distorted mic bleed
 * 2. Long WebXR candidate answer fragmented across 10+ rolling mic chunks -> aggregated into ONE turn
 * 3. Interviewer multi-part question pauses + STABLE/FINAL state distinction + follow-up linkage
 * 4. Candidate speaking 1st-person while interviewer playback is audible -> preserved as CANDIDATE
 * 5. Interviewer interruption mid-candidate answer -> marks candidate turn interrupted + aborts stale gen
 * 6. Backchannels ("hmm", "right", "okay") do NOT split or interrupt active candidate turn
 * 7. Humanized student prompt tone & holistic round/feedback/answer memory continuity
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ConversationTurnManager } = require('../dist-electron/main/services/conversationTurnManager.js');
const { GroqService } = require('../dist-electron/main/services/groqService.js');
const { isWhisperHallucination } = require('../dist-electron/shared/speechClassifier.js');

test('Post-Interview Audit: Echo Suppression, Candidate Aggregation & Humanized Context', async (t) => {
  const triggered = [];
  const mgr = new ConversationTurnManager({
    adaptiveEndpointing: {
      enabled: true,
      midSentenceSilenceMs: 120,
      multiPartGraceMs: 85,
      shortFollowUpSilenceMs: 60,
      bargeInSilenceMs: 60,
      maxAccumulationMs: 6000,
    },
  });
  mgr.onTriggerQuestion = (q, meta) => triggered.push({ q, meta });
  t.after(() => mgr.dispose());

  // ── 1. Multi-part interviewer question captured on loopback + distorted room echo on mic ──
  mgr.notifyChannelVad('interviewer_loopback', 'speech', 100);
  const qPart1 = mgr.ingestUtterance(
    'In ORBIT ZERO, during a critical simulated satellite downlink',
    'interviewer_loopback',
    { seq: 45, monoStartMs: 100, monoEndMs: 1700, endReason: 'max_duration' }
  );
  assert.equal(qPart1.isAccumulating, true);
  assert.equal(qPart1.transcriptState, 'STABLE');
  assert.equal(triggered.length, 0);

  const qPart2 = mgr.ingestUtterance(
    'the rendering frame rate drops to 45 FPS. How do you decouple fixed simulation timesteps?',
    'interviewer_loopback',
    { seq: 46, monoStartMs: 1700, monoEndMs: 3600, endReason: 'silence' }
  );
  assert.equal(qPart2.isAccumulating, true);
  assert.equal(qPart2.transcriptState, 'STABLE');

  // Delayed/distorted room bleed arrives via mic ("rendering" -> "lingering", delayed across 5.5s rolling chunk)
  const distortedEcho = mgr.ingestUtterance(
    'The lingering frame rate drops to 45 FPS and mission clock.',
    'microphone',
    { seq: 122, monoStartMs: 3800, monoEndMs: 7800 }
  );
  assert.equal(distortedEcho.isAcousticEcho, true, 'Distorted room echo during/after playback must be suppressed');
  assert.equal(distortedEcho.speaker, 'SYSTEM_AUDIO');
  assert.equal(distortedEcho.triggered, false);

  mgr.notifyChannelVad('interviewer_loopback', 'silence', 3620);
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(triggered.length, 1, 'Expected single unified finalized interviewer turn');
  assert.match(triggered[0].q, /rendering frame rate drops to 45 FPS/i);
  assert.match(triggered[0].q, /decouple fixed simulation timesteps/i);

  mgr.markAnswerReady(
    triggered[0].q,
    'Right now in ORBIT ZERO I run an accumulator fixed-timestep loop detached from render FPS.',
    ['Accumulator fixed timestep', 'Detached from FPS', 'Replayable input events'],
    triggered[0].meta.generationId
  );

  // ── 2. Long WebXR answer split across 10 rolling mic chunks -> ONE aggregated candidate turn ──
  const candChunks = [
    'I built the ORBIT ZERO simulation with a fixed timestep accumulator',
    'simulation with a fixed timestep accumulator running at 60 Hz.',
    'Each frame the engine decouples mission time from Three.js rendering FPS.',
    'Downlink window geometry is computed on integer simulation ticks',
    'while procedural hardware state stays outside React render cycles.',
    'So even if frame rate drops to 45 FPS mission events never drift.',
    'For hand tracking inputs I timestamp and buffer pointer events',
    'in an ordered command queue before stepping physics.',
    'Right now telemetry replay uses seeded deterministic inputs in Meta IWER',
    'even without a physical Quest 3 headset on my desk.',
  ];

  for (let i = 0; i < candChunks.length; i++) {
    const res = mgr.ingestUtterance(candChunks[i], 'microphone', {
      seq: 101 + i,
      monoStartMs: 9000 + i * 1000,
      monoEndMs: 9900 + i * 1000,
    });
    assert.equal(res.speaker, 'CANDIDATE');
    assert.equal(res.triggered, false);
    assert.equal(res.transcriptState, 'STABLE', 'Streaming candidate chunks should report STABLE while aggregating');
  }

  // ── 3. Backchannels mid-candidate response NEVER fragment or break candidate accumulation ──
  for (const bc of ['hmm', 'right', 'okay']) {
    const bcRes = mgr.ingestUtterance(bc, 'interviewer_loopback', {
      seq: 47,
      monoStartMs: 14_000,
      monoEndMs: 14_200,
    });
    assert.equal(bcRes.isBackchannel, true);
    assert.equal(bcRes.triggered, false);
  }

  // Verify ALL 10 chunks collapsed into ONE accumulating CANDIDATE turn with all 10 source_segments
  const midTurns = mgr.memory.getTurns().filter((x) => x.speaker === 'CANDIDATE');
  assert.equal(midTurns.length, 1, '10 rolling mic chunks MUST aggregate into 1 coherent candidate turn');
  assert.equal(midTurns[0].turn_status, 'accumulating');
  assert.equal(midTurns[0].source_segments?.length, 10);
  assert.equal(midTurns[0].source_segments?.[0].seq, 101);
  assert.equal(midTurns[0].source_segments?.[9].seq, 110);
  assert.match(midTurns[0].corrected_transcript, /fixed timestep accumulator running at 60 Hz/i);
  assert.match(midTurns[0].corrected_transcript, /without a physical Quest 3/i);

  // ── 4. Candidate speaks 1st-person while interviewer speaker fades -> preserved cleanly ──
  mgr.notifyChannelVad('interviewer_loopback', 'speech', 19_500);
  const overlapCand = mgr.ingestUtterance(
    'Wait let me clarify — in my build I keep UI overlays throttled separately.',
    'microphone',
    { seq: 111, monoStartMs: 19_600, monoEndMs: 20_400 }
  );
  assert.equal(overlapCand.speaker, 'CANDIDATE');
  assert.equal(overlapCand.isAcousticEcho, false);
  mgr.notifyChannelVad('interviewer_loopback', 'silence', 20_100);

  // ── 5. Interviewer interrupts / asks follow-up with feedback -> candidate turn finalized/interrupted & linked ──
  const preFollowGen = mgr.beginGeneration('Pending guard check');
  const follow = mgr.ingestUtterance(
    'Good point. How would your catch-up policy avoid a spiral of death under heavy CPU load?',
    'interviewer_loopback',
    { seq: 48, monoStartMs: 21_000, monoEndMs: 22_300, endReason: 'silence' }
  );
  assert.equal(follow.isBargeIn, true);
  assert.equal(preFollowGen.signal.aborted, true);

  await new Promise((r) => setTimeout(r, 140));
  assert.equal(triggered.length, 2);

  mgr.markAnswerReady(
    triggered[1].q,
    'Right now I cap frame delta at 100ms per tick.',
    ['Max delta clamp', 'Bounded steps per frame', 'Graceful telemetry degrade'],
    triggered[1].meta.generationId
  );

  const finalTurns = mgr.memory.getTurns();
  const iqTurns = finalTurns.filter((x) => x.speaker === 'INTERVIEWER');
  const candTurns = finalTurns.filter((x) => x.speaker === 'CANDIDATE');
  assert.equal(candTurns.length, 1);
  assert.equal(candTurns[0].turn_status, 'interrupted');
  assert.equal(candTurns[0].interruption_status, 'interrupted_candidate');
  assert.equal(iqTurns[1].parent_turn_id, iqTurns[0].turn_id);

  const snap = mgr.getSnapshot();
  assert.ok(snap.memory?.currentRound, 'Expected currentRound tracked');
  assert.ok(
    Array.isArray(snap.memory?.interviewerFeedback) && snap.memory.interviewerFeedback.length >= 1,
    'Expected interviewer feedback snippet recorded'
  );
  const memPrompt = mgr.memory.formatMemoryBlockForPrompt();
  assert.match(memPrompt, /Interview Round/i);
  assert.match(memPrompt, /Recent Interviewer Feedback/i);

  // ── 6. Candidate clean finalization without interruption (timeout/explicit flush) ──
  const resAfter = mgr.ingestUtterance(
    'I built a hard cap of 4 physics substeps per render frame so slow laptops stay responsive.',
    'microphone',
    { seq: 112, monoStartMs: 24_000, monoEndMs: 25_000 }
  );
  assert.equal(resAfter.speaker, 'CANDIDATE');
  mgr.flushPendingCandidateResponse();
  const finalizedCand = mgr.memory.getTurns().filter((x) => x.speaker === 'CANDIDATE').pop();
  assert.equal(finalizedCand?.turn_status, 'finalized');

  // ── 7. Humanized student prompt tone + domain lock & hardware guardrail preservation ──
  const groq = new GroqService();
  const fePrompt = groq.buildSystemPrompt('Around 75-110 words', 'frontend', 'ORBIT ZERO');
  assert.match(fePrompt, /NEVER use stiff AI filler/i);
  assert.match(fePrompt, /Built-vs-Proposed/i);
  assert.match(fePrompt, /BAD vs GOOD/i);
  assert.match(fePrompt, /breathable spoken beats/i);
  assert.equal(/personal knowledge base/i.test(fePrompt), false);
  assert.equal(/\bcubesat\b|\besp32\b|\blora\b/i.test(fePrompt), false);

  const hwPrompt = groq.buildSystemPrompt('Around 75-110 words', 'hardware_space', 'RESOLVE 3U CubeSat');
  assert.match(hwPrompt, /educational demonstrator/i);

  // ── 8. Whisper prompt-leakage noise rejection ──
  assert.equal(isWhisperHallucination('ZERO, INTER, WASAPI.'), true);
  assert.equal(isWhisperHallucination('RESOLVE 3U CENES.'), true);

  // ── 9. Real-log bug fixes: Retroactive echo purge + 1-word backchannel guard + VAD-held candidate turn ──
  const raceMgr = new ConversationTurnManager({
    adaptiveEndpointing: {
      enabled: true,
      midSentenceSilenceMs: 120,
      multiPartGraceMs: 85,
      shortFollowUpSilenceMs: 60,
      bargeInSilenceMs: 60,
      maxAccumulationMs: 6000,
      candidateFinalizeSilenceMs: 220,
    },
  });
  raceMgr.onTriggerQuestion = () => {};
  t.after(() => raceMgr.dispose());

  // 9a. 1-word backchannels ("Right.", "Mm-hmm.") on loopback must NEVER trigger false echo on candidate speech
  raceMgr.ingestUtterance('Walk through your UART binary packet framing.', 'interviewer_loopback', {
    seq: 1,
    monoStartMs: 1000,
    monoEndMs: 2200,
    endReason: 'silence',
  });
  await new Promise((r) => setTimeout(r, 150));

  raceMgr.ingestUtterance('Right.', 'interviewer_loopback', { seq: 2, monoStartMs: 2400, monoEndMs: 2600 });
  raceMgr.ingestUtterance('Mm-hmm.', 'interviewer_loopback', { seq: 3, monoStartMs: 2700, monoEndMs: 2900 });

  const notEcho = raceMgr.ingestUtterance(
    'Right, so a 1-byte length, a 1-byte command ID, the payload and finally an 8-bit CRC checksum.',
    'microphone',
    { seq: 8, monoStartMs: 3000, monoEndMs: 4200 }
  );
  assert.equal(notEcho.isAcousticEcho, false, '1-word backchannel must NEVER poison candidate speech as echo');
  assert.equal(notEcho.speaker, 'CANDIDATE');

  // 9b. Continuous candidate chunks kept alive by mic VAD 'speech' stay in ONE turn (never segs=1 split)
  for (let c = 0; c < 4; c++) {
    raceMgr.notifyChannelVad('microphone', 'speech', 4500 + c * 150);
    await new Promise((r) => setTimeout(r, 140));
    raceMgr.ingestUtterance(`Then UART consumer validates chunk ${c} checksum deterministically.`, 'microphone', {
      seq: 9 + c,
      monoStartMs: 4550 + c * 150,
      monoEndMs: 4680 + c * 150,
    });
  }
  const aggCandTurns = raceMgr.memory.getTurns().filter((x) => x.speaker === 'CANDIDATE');
  assert.equal(aggCandTurns.length, 1, 'Mic VAD speech must hold continuous chunks in ONE candidate turn');
  assert.equal(aggCandTurns[0].source_segments?.length, 5);

  // 9c. Retroactive echo purge: fast mic echo (#13) arrives BEFORE slow loopback (#10)
  raceMgr.flushPendingCandidateResponse();
  raceMgr.ingestUtterance('Hmm, okay. Next, your RF localisation process.', 'microphone', {
    seq: 13,
    monoStartMs: 10_000,
    monoEndMs: 11_000,
  });
  assert.ok(
    raceMgr.memory.getSnapshot().previousQuestions !== undefined &&
      raceMgr.getSnapshot().candidateSpokenBuffer.includes('RF localisation'),
    'Mic segment temporarily buffered before loopback arrives'
  );

  // Now slower Channel A loopback transcript of the SAME utterance lands 900ms later -> retroactively purges #13!
  raceMgr.ingestUtterance(
    'Mm-hmm, okay. Next, your RF localisation project. Tell me the core idea behind that.',
    'interviewer_loopback',
    { seq: 10, monoStartMs: 10_050, monoEndMs: 12_200, endReason: 'silence' }
  );
  assert.equal(
    /RF localisation process/i.test(raceMgr.getSnapshot().candidateSpokenBuffer),
    false,
    'Retroactive echo purge must scrub fast mic echo once Channel A loopback confirms it'
  );

  console.log('[PostInterviewAuditSuite] All 10 post-interview reliability & humanized tone scenarios passed!');
});
