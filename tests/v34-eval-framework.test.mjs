import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ConversationTurnManager } = require('../dist-electron/main/services/conversationTurnManager.js');
const {
  SpeakerAttributionService,
  computeAcousticEchoCorrelation,
} = require('../dist-electron/main/services/speakerAttributionService.js');
const {
  IncrementalTranscriptService,
  deduplicateRollingBoundary,
  computeWordErrorRate,
} = require('../dist-electron/main/services/incrementalTranscriptService.js');
const { AnswerQualityCoachService } = require('../dist-electron/main/services/answerQualityCoachService.js');
const { ContextBuilder } = require('../dist-electron/main/services/contextBuilder.js');
const { GroqService } = require('../dist-electron/main/services/groqService.js');
const {
  ClaimCheckService,
  classifyEvidenceSource,
} = require('../dist-electron/main/services/claimCheckService.js');
const { AdbBridgeService } = require('../dist-electron/main/services/adbBridgeService.js');
const {
  isInterviewerBackchannel,
  isWhisperHallucination,
} = require('../dist-electron/shared/speechClassifier.js');

test('v3.4 Evaluation Framework (12 End-to-End Conversational & Grounding Scenarios)', async (t) => {
  const triggered = [];
  const mgr = new ConversationTurnManager();
  mgr.onTriggerQuestion = (q, meta) => triggered.push({ q, meta });
  t.after(() => mgr.dispose());

  // 1. Normal Interviewer Question (WASAPI Loopback)
  const s1 = mgr.ingestUtterance(
    'Walk me through how OpportunityOS handles vector matching.',
    'interviewer_loopback',
    {
      deviceName: 'Speakers / Headphones (Realtek Audio) [Loopback]',
      startMs: 1000,
      endMs: 2800,
      rmsPeak: 0.14,
    }
  );
  assert.equal(s1.speaker, 'INTERVIEWER');
  assert.equal(s1.attribution.deviceName, 'Speakers / Headphones (Realtek Audio) [Loopback]');
  assert.equal(s1.triggered, true);
  assert.equal(triggered.length, 1);
  assert.equal(triggered[0].meta.generationId, 'gen_1');
  assert.equal(mgr.getSnapshot().currentGenerationId, 'gen_1');

  // 2. Candidate Long Spoken Answer Without False Self-Trigger
  const committed1 = mgr.markAnswerReady(
    'Walk me through how OpportunityOS handles vector matching.',
    'I built OpportunityOS using Vertex AI embeddings and Gemini ranking over student profiles in <20 days.',
    ['Vertex AI embeddings', 'Gemini ranking logic', 'Built in under 20 days'],
    'gen_1',
    ['Why did you choose Gemini?', 'What were the main limitations?']
  );
  assert.equal(committed1, true);
  assert.equal(mgr.getSnapshot().phase, 'CANDIDATE_ANSWERING');

  const candSeg1 = mgr.ingestUtterance(
    'So in OpportunityOS I indexed applicant profiles with Vertex AI embeddings first.',
    'microphone',
    { startMs: 3200, endMs: 5800, rmsPeak: 0.12 }
  );
  const candSeg2 = mgr.ingestUtterance(
    'Then I used Gemini ranking logic to match candidate skills cleanly.',
    'microphone',
    { startMs: 6000, endMs: 8400, rmsPeak: 0.13 }
  );
  assert.equal(candSeg1.speaker, 'CANDIDATE');
  assert.equal(candSeg1.triggered, false);
  assert.equal(candSeg2.speaker, 'CANDIDATE');
  assert.equal(candSeg2.triggered, false);
  assert.equal(triggered.length, 1, 'Candidate speech must trigger 0 false regenerations');
  assert.equal(mgr.getSnapshot().coveredAnchors[0], true);
  assert.equal(mgr.getSnapshot().coveredAnchors[1], true);

  // 3. Acoustic & Textual Speaker-Bleed Echo Suppression
  const refPcm = new Float32Array(2000);
  const micBleedPcm = new Float32Array(2000);
  const unrelatedPcm = new Float32Array(2000);
  for (let i = 0; i < 2000; i++) {
    refPcm[i] = Math.sin(i * 0.05) + 0.35 * Math.cos(i * 0.11);
    unrelatedPcm[i] = Math.sin(i * 0.43);
  }
  for (let i = 120; i < 2000; i++) {
    micBleedPcm[i] = refPcm[i - 120] * 0.6;
  }
  const bleedCorr = computeAcousticEchoCorrelation(micBleedPcm, refPcm, 300);
  const noiseCorr = computeAcousticEchoCorrelation(unrelatedPcm, refPcm, 300);
  assert.ok(bleedCorr >= 0.7, `Expected lag-tolerant bleed corr >= 0.70, got ${bleedCorr}`);
  assert.ok(noiseCorr < 0.35, `Expected uncorrelated noise corr < 0.35, got ${noiseCorr}`);

  const attrSvc = new SpeakerAttributionService();
  attrSvc.attributeUtterance({
    text: 'Explain how your RAG pipeline prevents hallucinations?',
    channel: 'interviewer_loopback',
    deviceName: 'Realtek Loopback',
    startMs: 5000,
    endMs: 7000,
  });
  const echoRes = attrSvc.attributeUtterance({
    text: 'how your RAG pipeline prevents hallucinations',
    channel: 'microphone',
    startMs: 7400,
    endMs: 8800,
  });
  assert.equal(echoRes.isAcousticEcho, true);
  assert.equal(echoRes.speaker, 'SYSTEM_AUDIO');

  // 4. Mid-Answer Barge-In + Race-Safe Generation Fencing
  const bargeRes = mgr.ingestUtterance(
    'Wait, hold on, why did you choose SQLite instead of PostgreSQL?',
    'microphone',
    { startMs: 9000, endMs: 11200, rmsPeak: 0.15 }
  );
  assert.equal(bargeRes.isBargeIn, true);
  assert.equal(bargeRes.triggered, true);
  assert.equal(triggered.length, 2);

  const bargeMeta = triggered[1].meta;
  assert.equal(bargeMeta.generationId, 'gen_2');
  assert.equal(bargeMeta.previousGenerationId, 'gen_1');
  assert.equal(mgr.isActiveGeneration('gen_1'), false);
  assert.equal(mgr.isActiveGeneration('gen_2'), true);
  assert.equal(mgr.getSnapshot().bargeInCount >= 1, true);
  assert.ok(bargeMeta.interruptionContext, 'InterruptionRecoveryContext must be attached');
  assert.equal(
    bargeMeta.interruptionContext.previous_question,
    'Walk me through how OpportunityOS handles vector matching.'
  );
  assert.ok(
    bargeMeta.interruptionContext.candidate_partial_answer.includes('Vertex AI'),
    'Must preserve candidate partial answer before interruption'
  );
  assert.match(
    bargeMeta.interruptionContext.interruption_question,
    /why did you choose SQLite instead of PostgreSQL\?/i
  );

  // Late response for cancelled gen_1 MUST NOT overwrite gen_2
  const lateCommit = mgr.markAnswerReady(
    'Walk me through how OpportunityOS handles vector matching.',
    'STALE ANSWER FROM GEN_1 THAT MUST NEVER OVERWRITE',
    ['Stale anchor'],
    'gen_1'
  );
  assert.equal(lateCommit, false);
  assert.equal(mgr.getSnapshot().currentGenerationId, 'gen_2');
  assert.notEqual(
    mgr.getLastQuestionAndAnswer().answer,
    'STALE ANSWER FROM GEN_1 THAT MUST NEVER OVERWRITE'
  );

  // Commit gen_2 cleanly
  assert.equal(
    mgr.markAnswerReady(
      'why did you choose SQLite instead of PostgreSQL?',
      'I picked SQLite for zero-config embedded local state on Android and desktop.',
      ['Zero-config embedded state', 'Single-file portability'],
      'gen_2'
    ),
    true
  );

  // 5. Contextual Backchannel vs Real Question
  for (const nod of ['mm-hmm', 'interesting', 'go ahead', 'okay cool']) {
    assert.equal(isInterviewerBackchannel(nod), true, `Should classify "${nod}" as backchannel`);
    const dec = mgr.ingestUtterance(nod, 'interviewer_loopback', { startMs: 12000, endMs: 12500 });
    assert.equal(dec.isBackchannel, true);
    assert.equal(dec.triggered, false);
  }
  assert.equal(isInterviewerBackchannel('Okay, then why did you choose SQLite?'), false);
  assert.equal(isInterviewerBackchannel('Right, how does latency scale?'), false);
  const realFollowUp = mgr.ingestUtterance(
    'Okay, then why did you choose SQLite over Redis?',
    'interviewer_loopback',
    { startMs: 13000, endMs: 15000 }
  );
  assert.equal(realFollowUp.speaker, 'INTERVIEWER');
  assert.equal(realFollowUp.isBackchannel, false);
  assert.equal(realFollowUp.triggered, true);
  assert.equal(triggered[triggered.length - 1].meta.generationId, 'gen_3');
  mgr.markAnswerReady(
    'Okay, then why did you choose SQLite over Redis?',
    'Because local SQLite persists offline without an external daemon.',
    ['Offline disk persistence'],
    'gen_3'
  );

  // 6. Ambiguous / UNCERTAIN Speech Handling (never silently dropped)
  const uncertainDec = mgr.ingestUtterance('maybe latency', 'interviewer_loopback', {
    startMs: 16000,
    endMs: 16600,
  });
  assert.equal(uncertainDec.speaker, 'UNCERTAIN');
  assert.equal(uncertainDec.isUncertain, true);
  assert.equal(uncertainDec.triggered, false);
  assert.equal(mgr.getSnapshot().uncertainPendingText, 'maybe latency');

  // 7. Rolling 5.5s Boundary Deduplication & Incremental ASR States
  const dedup = deduplicateRollingBoundary(
    'I used BLE GATT services to advertise packets',
    'to advertise packets across offline Android peers'
  );
  assert.equal(dedup.overlapWordsRemoved, 3);
  assert.equal(dedup.merged, 'I used BLE GATT services to advertise packets across offline Android peers');

  const incSvc = new IncrementalTranscriptService();
  const ev1 = incSvc.ingestInterim('interviewer_loopback', 'How did you implement', 1000, 'INTERVIEWER');
  assert.equal(ev1.state, 'INTERIM');
  assert.equal(ev1.shouldTriggerGeneration, false);
  const ev2 = incSvc.ingestInterim(
    'interviewer_loopback',
    'How did you implement matching logic',
    1600,
    'INTERVIEWER'
  );
  assert.equal(ev2.state, 'STABLE');
  assert.equal(ev2.shouldTriggerGeneration, false);
  const ev3 = incSvc.ingestFinal(
    'interviewer_loopback',
    'Why did you implement matching logic',
    {
      speaker: 'INTERVIEWER',
      confidence: 0.9,
      isAcousticEcho: false,
      channel: 'interviewer_loopback',
      startMs: 1000,
      endMs: 2400,
      reason: 'final revision',
    }
  );
  assert.equal(ev3.state, 'REVISED');
  assert.equal(
    computeWordErrorRate('explain how SQLite works offline', 'explain how SQLite works offline'),
    0
  );
  assert.ok(computeWordErrorRate('explain SQLite offline', 'explain Postgres online') > 0.5);

  // 8. Multi-Turn Follow-Up Context Memory (4-Turn Chain)
  const memMgr = new ConversationTurnManager();
  t.after(() => memMgr.dispose());
  memMgr.onTriggerQuestion = () => {};
  const ctxBuilder = new ContextBuilder();

  const chain = [
    ['Explain OpportunityOS', 'OpportunityOS is an AI discovery and SOP platform using Vertex AI.'],
    ['How did you implement matching?', 'Matching combines Vertex AI vector similarity and Gemini ranking.'],
    ['Why did you use Gemini?', 'Gemini handled nuanced career-goal reasoning and structured SOP synthesis.'],
    ['What were the limitations?', 'Main limitations were cold-start latency and API quota constraints.'],
  ];
  const chatHist = [];
  for (let i = 0; i < chain.length; i++) {
    const [q, a] = chain[i];
    const resolved = ctxBuilder.resolveQueryWithHistory(q, chatHist, memMgr.getSnapshot().memory);
    if (i > 0) {
      assert.equal(resolved.activeTopic, 'OpportunityOS', `Turn ${i + 1} must retain OpportunityOS`);
      assert.equal(resolved.isFollowUp, true);
    }
    const gen = memMgr.beginGeneration(q);
    memMgr.markAnswerReady(q, a, [`Anchor ${i + 1}`], gen.generationId);
    chatHist.push({ role: 'user', content: q }, { role: 'assistant', content: a });
  }
  const finalMem = memMgr.getSnapshot().memory;
  assert.equal(finalMem.activeProject, 'OpportunityOS');
  assert.ok(finalMem.technicalDecisions.includes('Vertex AI'));
  assert.ok(finalMem.technicalDecisions.includes('Gemini'));
  assert.ok(finalMem.explainedConcepts.length >= 3);

  // 9. Screen Coding Problem + Evidence Ownership Boundary
  mgr.setScreenSequence(42);
  assert.equal(mgr.getSnapshot().memory.activeScreenSequence, 42);

  assert.deepEqual(classifyEvidenceSource('my_data_resume', 'Artas_Resume.pdf'), {
    evidenceCategory: 'resume',
    ownershipBoundary: 'candidate_owned',
  });
  assert.deepEqual(classifyEvidenceSource('my_data_portfolio', 'projects.md'), {
    evidenceCategory: 'project_dossier',
    ownershipBoundary: 'candidate_owned',
  });
  assert.deepEqual(classifyEvidenceSource('screen_context', 'Window OCR'), {
    evidenceCategory: 'screen_context',
    ownershipBoundary: 'observed_on_screen',
  });
  assert.deepEqual(classifyEvidenceSource('vscode_api', 'editor.ts'), {
    evidenceCategory: 'source_code_inspection',
    ownershipBoundary: 'observed_on_screen',
  });
  assert.deepEqual(classifyEvidenceSource('conversation_history', 'Turn 1'), {
    evidenceCategory: 'conversation_history',
    ownershipBoundary: 'conversational_context',
  });

  const checker = new ClaimCheckService({ getApiKey: () => '' });
  const claimRes = await checker.verify(
    'Tell me about OpportunityOS prize',
    'I personally won $50,000 first prize at the hackathon.',
    'OpportunityOS won Runner-Up sharing a $50,000 prize pool among 15 teams.',
    {
      generationId: 'gen_9',
      evidenceSources: [
        { source: 'my_data_portfolio', sectionTitle: 'OpportunityOS', excerpt: '1 of 15 Runner-Up teams' },
        { source: 'screen_context', sectionTitle: 'Live IDE', excerpt: 'problem statement' },
      ],
    }
  );
  assert.equal(claimRes.overallStatus, 'UNSUPPORTED');
  assert.equal(claimRes.generationId, 'gen_9');
  assert.equal(claimRes.claimTrace.length, 2);
  assert.equal(claimRes.claimTrace[0].ownershipBoundary, 'candidate_owned');
  assert.equal(claimRes.claimTrace[1].ownershipBoundary, 'observed_on_screen');

  // 10. Adaptive Answer Length Selection
  const groq = new GroqService();
  assert.equal(groq.selectAdaptiveLength('What is RAG?', 'general', 'auto'), 'quick');
  assert.equal(
    groq.selectAdaptiveLength('Tell me about how AFTERNET works offline', 'general', 'auto'),
    'normal'
  );
  assert.equal(
    groq.selectAdaptiveLength(
      'Walk me through the full architecture and tradeoffs of OpportunityOS',
      'system_design',
      'auto'
    ),
    'deep'
  );
  assert.equal(
    groq.selectAdaptiveLength('Explain full distributed architecture', 'system_design', 'quick'),
    'quick'
  );
  mgr.setAnswerLengthMode('deep');
  assert.equal(mgr.getSnapshot().answerLengthMode, 'deep');

  // 11. Live 7-Dimension Answer Quality Coach
  const coach = new AnswerQualityCoachService();
  const shallowEval = coach.evaluateSpokenAnswer({
    question: 'Why did you use SQLite in AFTERNET?',
    spokenAnswer: 'Yeah SQLite is good and fast I used it there.',
    targetLength: 'normal',
  });
  assert.ok(shallowEval.missingEvidence.length >= 1, 'Shallow buzzword answer must flag missingEvidence');
  assert.equal(shallowEval.incorrectStatements.length, 0, 'Missing evidence != factual contradiction');

  const repeatedEval = coach.evaluateSpokenAnswer({
    question: 'Why did you choose SQLite instead of PostgreSQL?',
    spokenAnswer:
      'I chose SQLite instead of PostgreSQL because local offline writes need zero-config portability, local offline writes avoid external database daemons with sub-5ms latency.',
    claimCheck: {
      overallStatus: 'UNSUPPORTED',
      summaryBadge: '🛑 1 Contradiction',
      notes: ['AFTERNET SQLite encryption is not implemented.'],
      checkedBy: 'deterministic_rules',
      checkedAt: new Date().toISOString(),
    },
    targetLength: 'normal',
  });
  assert.equal(repeatedEval.unnecessaryRepetition.detected, true);
  assert.ok(repeatedEval.incorrectStatements.length >= 1);
  assert.equal(repeatedEval.technicalCorrectness.label, 'Issue Detected');

  // 12. USB ADB Bridge, Unified Chat History Sync & Stale-State Resilience
  const adb = new AdbBridgeService();
  t.after(() => adb.stopWatchdog());
  assert.ok(Array.isArray(adb.getDevices()));
  await adb.resolveAdbPath();

  mgr.upsertChatMessage({
    id: 'u_gen_test',
    role: 'user',
    text: 'Explain OpportunityOS.',
    timestamp: new Date().toISOString(),
    source: 'typed',
    generationId: 'gen_test',
  });
  mgr.upsertChatMessage({
    id: 'a_gen_test',
    role: 'assistant',
    text: 'OpportunityOS uses Vertex AI and Gemini.',
    timestamp: new Date().toISOString(),
    generationId: 'gen_test',
  });
  mgr.attachClaimCheck('gen_test', {
    overallStatus: 'SUPPORTED',
    summaryBadge: '✅ Supported',
    notes: [],
    checkedBy: 'deterministic_rules',
    checkedAt: new Date().toISOString(),
    generationId: 'gen_test',
  });
  assert.equal(mgr.getChatMessages().length, 2);
  assert.equal(mgr.getChatMessages()[1].claimCheck.overallStatus, 'SUPPORTED');

  mgr.reset();
  const afterReset = mgr.getSnapshot();
  assert.equal(afterReset.phase, 'LISTENING');
  assert.equal(afterReset.turnCount, 0);
  assert.equal(afterReset.memory.activeProject, '');
  assert.equal(afterReset.uncertainPendingText, undefined);
  assert.equal(mgr.getChatMessages().length, 0);
  assert.equal(mgr.getChatHistory().length, 0);

  // 13. Whisper silence/foreign hallucination filtering & 4s duplicate-question guard
  assert.equal(isWhisperHallucination('Thank you.'), true);
  assert.equal(isWhisperHallucination('Редактор субтитров А.Семкин'), true);

  const dedupMgr = new ConversationTurnManager();
  t.after(() => dedupMgr.dispose());
  let dedupTriggers = 0;
  dedupMgr.onTriggerQuestion = () => {
    dedupTriggers++;
  };
  const firstQ = dedupMgr.ingestUtterance('Tell me about your future plans.', 'microphone', {
    startMs: 1000,
    endMs: 2500,
  });
  const secondQ = dedupMgr.ingestUtterance('Tell me about your future plans.', 'microphone', {
    startMs: 2700,
    endMs: 4200,
  });
  assert.equal(firstQ.triggered, true);
  assert.equal(secondQ.triggered, false);
  assert.equal(dedupTriggers, 1);
});
