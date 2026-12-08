import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ConversationTurnManager } = require('../dist-electron/main/services/conversationTurnManager.js');
const {
  classifyUtterance,
  computeAnchorCoverage,
  extractEmbeddedInterruption,
  isInterviewerBackchannel,
  isWhisperHallucination,
} = require('../dist-electron/shared/speechClassifier.js');

test('Conversational Turn & Mid-Answer Barge-In Suite (12 Parakeet-Class Scenarios)', async (t) => {
  const triggeredCalls = [];
  const mgr = new ConversationTurnManager();
  mgr.onTriggerQuestion = (q, meta) => {
    triggeredCalls.push({ q, meta });
  };
  t.after(() => mgr.dispose());

  // 1. Clean interviewer question -> triggers AI
  const d1 = mgr.ingestUtterance('Walk me through how AFTERNET discovers nearby nodes offline.', 'microphone');
  assert.equal(d1.role, 'question');
  assert.equal(d1.triggered, true);
  assert.equal(d1.isBargeIn, false);
  assert.equal(triggeredCalls.length, 1);

  // Mark AI answer ready with 3 Glance Anchors
  mgr.markAnswerReady(
    'Walk me through how AFTERNET discovers nearby nodes offline.',
    'I built AFTERNET using Android BLE GATT advertising and FastAPI desktop bridging with ECDSA P-256 signatures, while SQLite encryption at rest is not implemented.',
    ['Android BLE GATT mesh', 'ECDSA P-256 packet signatures', 'SQLite encryption unimplemented']
  );
  assert.equal(mgr.getSnapshot().phase, 'CANDIDATE_ANSWERING');

  // 2. Candidate reading/echoing AI suggestion -> answer, NEVER triggers AI, checks off Anchor 1
  const d2 = mgr.ingestUtterance(
    'So I built AFTERNET using Android BLE GATT and a FastAPI desktop bridge.',
    'microphone'
  );
  assert.equal(d2.role, 'answer');
  assert.equal(d2.triggered, false);
  assert.equal(triggeredCalls.length, 1);
  assert.equal(mgr.getSnapshot().coveredAnchors[0], true);

  // 3. Candidate speaking 1st-person paraphrase -> answer, checks off Anchor 2, NEVER triggers AI
  const d3 = mgr.ingestUtterance(
    'For integrity I used ECDSA P-256 packet signatures across packets.',
    'microphone'
  );
  assert.equal(d3.role, 'answer');
  assert.equal(d3.triggered, false);
  assert.equal(mgr.getSnapshot().coveredAnchors[1], true);
  assert.equal(mgr.getSnapshot().coveredAnchors[2], false);

  // 4. Interviewer backchannels during candidate speech ("mm-hmm", "interesting", "go ahead") -> ignored!
  for (const nod of ['mm-hmm', 'interesting', 'okay cool', 'go ahead']) {
    assert.equal(isInterviewerBackchannel(nod), true, `Expected backchannel true for "${nod}"`);
    const dn = mgr.ingestUtterance(nod, 'interviewer_loopback');
    assert.equal(dn.isBackchannel, true);
    assert.equal(dn.triggered, false);
  }
  assert.equal(triggeredCalls.length, 1, 'Backchannels must never overwrite candidate answer');

  // 5. Single-mic merged mid-answer barge-in WITH '?'
  const mergedQ =
    'I stored peer messages locally on device. Wait, hold on, why did you choose SQLite over PostgreSQL?';
  const split1 = extractEmbeddedInterruption(mergedQ);
  assert.equal(split1.isBargeIn, true);
  assert.equal(split1.extractedQuestion, 'why did you choose SQLite over PostgreSQL?');

  const d5 = mgr.ingestUtterance(mergedQ, 'microphone');
  assert.equal(d5.role, 'question');
  assert.equal(d5.isBargeIn, true);
  assert.equal(d5.triggered, true);
  assert.equal(d5.extractedQuestion, 'why did you choose SQLite over PostgreSQL?');
  assert.equal(triggeredCalls.length, 2);
  assert.equal(triggeredCalls[1].meta.isBargeIn, true);
  assert.match(triggeredCalls[1].meta.candidateSpokenContext, /stored peer messages locally/i);

  // Reset answer ready for next interruption test
  mgr.markAnswerReady(
    'why did you choose SQLite over PostgreSQL?',
    'We needed zero-config embedded local persistence on Android without running a database server.',
    ['Zero-config embedded local store', 'Offline single-file reads', 'Encryption at rest pending']
  );

  // 6. Single-mic merged mid-answer barge-in WITHOUT '?' or punctuation
  const noPunctMerge =
    'I tuned ORBIT ZERO using Meta IWER emulation sorry to interrupt how would you test it on a real headset';
  const d6 = mgr.ingestUtterance(noPunctMerge, 'microphone');
  assert.equal(d6.role, 'question');
  assert.equal(d6.isBargeIn, true);
  assert.equal(d6.triggered, true);
  assert.equal(d6.extractedQuestion, 'how would you test it on a real headset');
  assert.equal(triggeredCalls.length, 3);

  // 7. Short sharp probing follow-ups ("Why SQLite?", "What's the time complexity?", "Any trade-offs?", "How about scaling?")
  mgr.markAnswerReady('how would you test it?', 'I would measure draw calls directly on Quest 3 GPU profiler.', []);
  for (const probe of ['Why SQLite?', "What's the complexity?", 'Any trade-offs?', 'How about scaling?']) {
    const cls = classifyUtterance(probe, {
      activeSuggestion: 'I would measure draw calls directly on Quest 3 GPU profiler.',
      hasActiveSuggestion: true,
      phase: 'CANDIDATE_ANSWERING',
    });
    assert.equal(cls.role, 'question', `Probe "${probe}" must be classified as question`);
    assert.equal(cls.isShortFollowUp, true);
    assert.equal(cls.isBargeIn, true);
  }

  // 8. Dedicated Channel A (WASAPI loopback) real mid-answer interruption
  const d8 = mgr.ingestUtterance('How does it recover if two nodes collide on the same channel?', 'interviewer_loopback');
  assert.equal(d8.role, 'question');
  assert.equal(d8.isBargeIn, true);
  assert.equal(d8.triggered, true);
  assert.equal(triggeredCalls.length, 4);

  // 9. Pin lock prevents incoming questions from overwriting active answer
  mgr.markAnswerReady('How does it recover?', 'We use backoff retries and sequence numbers.', ['Backoff retries', 'Sequence numbers']);
  const pinnedSnap = mgr.setPinned(true);
  assert.equal(pinnedSnap.phase, 'PINNED');
  const d9 = mgr.ingestUtterance('Tell me about OpportunityOS instead.', 'interviewer_loopback');
  assert.equal(d9.triggered, false);
  assert.equal(triggeredCalls.length, 4);
  mgr.setPinned(false);

  // 10. Anchor coverage calculation accuracy
  const cov = computeAnchorCoverage(
    'So in OpportunityOS we served 100 users and had a shared pool across 15 teams',
    ['100+ users served', 'Shared 15-winner $50,000 pool', 'Built solo in 20 days']
  );
  assert.deepEqual(cov, [true, true, false]);

  // 11. Whisper silence hallucinations ignored
  for (const noise of ['Thanks for watching.', 'Subtitles by Amara.org', 'cha cha cha', '...']) {
    assert.equal(isWhisperHallucination(noise), true);
    const dn = mgr.ingestUtterance(noise, 'microphone');
    assert.equal(dn.triggered, false);
  }

  // 12. Interview mode switching & debrief stats
  mgr.setInterviewMode('system_design');
  const stats = mgr.getSessionStats();
  assert.equal(mgr.getSnapshot().interviewMode, 'system_design');
  assert.equal(stats.totalQuestions, 4);
  assert.equal(stats.bargeInsHandled, 3);
  console.log(
    `[TurnBargeInTest] All 12 scenarios passed! questions=${stats.totalQuestions}, bargeInsHandled=${stats.bargeInsHandled}, anchorCoverage=${stats.anchorCoveragePercent}%`
  );
});
