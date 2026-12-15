import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { KnowledgeService } = require('../dist-electron/main/services/knowledgeService.js');
const { ContextBuilder } = require('../dist-electron/main/services/contextBuilder.js');
const { ConversationTurnManager } = require('../dist-electron/main/services/conversationTurnManager.js');
const { GroqService } = require('../dist-electron/main/services/groqService.js');
const { groqKeyManager } = require('../dist-electron/main/services/groqKeyManager.js');
const { normalizeTechnicalTranscript } = require('../dist-electron/main/services/transcriptionService.js');
const { detectNonProjectReset } = require('../dist-electron/main/services/topicResetDetector.js');
const {
  computeElementOffsetTopWithin,
  computeResponseAnchorScrollTop,
  isViewportNearLatestAnswer,
  resolveScrollAnchorKey,
} = require('../dist-electron/shared/scrollMath.js');

function loadGroqKeysFromEnvFile() {
  const envPath = path.join(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return [];
  const raw = fs.readFileSync(envPath, 'utf8');
  const keys = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    if (k === 'GROQ_API_KEYS' && v) {
      keys.push(...v.split(',').map((s) => s.trim()).filter(Boolean));
    } else if (k === 'GROQ_API_KEY' && v) {
      keys.push(v);
    }
  }
  return Array.from(new Set(keys));
}

test('Real-World Grounding Accuracy: Replay seq #1-#6 (Identity, Portfolio, AFTERNET, Quesat->CubeSat, Future Goals) & Anti-Hallucination', async (t) => {
  const repoDataDir = path.join(process.cwd(), 'data');
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ip-realworld-'));
  const kbSrc = path.join(repoDataDir, 'knowledge_base.json');
  if (fs.existsSync(kbSrc)) {
    fs.copyFileSync(kbSrc, path.join(tmpDataDir, 'knowledge_base.json'));
  }

  const profile = JSON.parse(fs.readFileSync(path.join(repoDataDir, 'profile.json'), 'utf8'));
  const ks = new KnowledgeService(tmpDataDir);
  ks.configure({ pythonPath: 'python', aiProvider: 'groq' });
  const ctx = new ContextBuilder();
  const groq = new GroqService();
  const turnMgr = new ConversationTurnManager();
  turnMgr.onTriggerQuestion = () => {};

  t.after(() => {
    turnMgr.dispose();
    ks.dispose();
    try {
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup issues
    }
  });

  await ks.syncProfile(profile, path.join(process.cwd(), 'my_data'));

  const chatHistory = [];
  const runPipelineStep = async (rawPrompt, simulatedAnswer) => {
    const norm = normalizeTechnicalTranscript(rawPrompt).correctedTranscript || rawPrompt;
    turnMgr.memory.resolveQuestion(norm);
    const memSnap = turnMgr.getSnapshot().memory;
    const resolved = ctx.resolveQueryWithHistory(norm, chatHistory, memSnap);
    const effectiveProject = resolved.activeTopic || '';
    const dom = ctx.detectDomain(resolved.searchQuery, {
      activeTopic: effectiveProject || undefined,
      targetRole: profile.targetJob?.title,
    });
    const hits = await ks.search(resolved.searchQuery, 5, {
      domain: dom,
      activeProject: effectiveProject || undefined,
    });
    const intent = ctx.detectIntent(norm, profile);
    const built = ctx.buildContext(
      norm,
      intent,
      profile,
      hits,
      resolved.activeTopic,
      resolved.isFollowUp,
      dom
    );
    const g = turnMgr.beginGeneration(norm, undefined, { rawQuestion: rawPrompt });
    turnMgr.markAnswerReady(norm, simulatedAnswer, ['Anchor 1'], g.generationId);
    chatHistory.push({ role: 'user', content: norm }, { role: 'assistant', content: simulatedAnswer });
    return { norm, memSnap, resolved, effectiveProject, dom, hits, intent, built };
  };

  // seq #1: What is your name?
  const s1 = await runPipelineStep('What is your name?', "I'm Artas Yaskar, a final-year Electrical Engineering student at UET Lahore.");
  assert.equal(s1.effectiveProject, '');
  assert.equal(s1.intent, 'general');
  assert.match(s1.built.contextString, /Direct Identity Guidance/i);
  assert.match(s1.built.contextString, /Artas Yaskar/i);
  assert.equal(groq.selectAdaptiveLength(s1.norm, 'general', 'auto'), 'quick');

  // seq #2: Tell me about your projects.
  const s2 = await runPipelineStep('Tell me about your projects.', 'I built OpportunityOS, AFTERNET, ORBIT ZERO, AegisFlow, and work on RESOLVE 3U CubeSat.');
  assert.equal(s2.effectiveProject, '');
  assert.match(s2.built.contextString, /Grounded Flagship Projects Overview/i);
  assert.match(s2.built.contextString, /OpportunityOS/i);
  assert.match(s2.built.contextString, /AFTERNET/i);
  assert.ok(s2.hits.some((c) => c.source === 'project'), 'Portfolio overview should include project chunks');
  assert.equal(groq.selectAdaptiveLength(s2.norm, 'general', 'auto'), 'normal');

  // seq #3: Can you explain your idea about Afternet?
  const s3 = await runPipelineStep(
    'Can you explain your idea about Afternet?',
    'AFTERNET uses Android BLE GATT store-carry-forward with Room SQLite and ECDSA P-256.'
  );
  assert.equal(s3.effectiveProject, 'AFTERNET');
  assert.equal(s3.memSnap.activeProject, 'AFTERNET');
  assert.match(s3.built.contextString, /AFTERNET/i);

  // seq #4: Tell me about your Quesat structure design. (immediately after AFTERNET!)
  const quesatNorm = normalizeTechnicalTranscript('Tell me about your Quesat structure design.');
  assert.equal(quesatNorm.rawTranscript, 'Tell me about your Quesat structure design.');
  assert.equal(quesatNorm.correctedTranscript, 'Tell me about your CubeSat structure design.');

  const s4 = await runPipelineStep(
    'Tell me about your Quesat structure design.',
    'The 3U PETG frame is 100x100x340 mm in OpenSCAD, an educational demonstrator approved for SUPARCO review.'
  );
  assert.equal(s4.effectiveProject, 'RESOLVE 3U CubeSat', 'Quesat must switch from AFTERNET to RESOLVE 3U CubeSat');
  assert.equal(s4.memSnap.activeProject, 'RESOLVE 3U CubeSat');
  assert.equal(s4.dom, 'hardware_space');
  assert.equal(s4.resolved.searchQuery.includes('AFTERNET'), false, 'Must NOT chain AFTERNET onto CubeSat question');
  assert.match(s4.built.contextString, /OpenSCAD/i);
  assert.match(s4.built.contextString, /educational demonstrator/i);
  assert.equal(/Room SQLite|BLE GATT|SOS packet|\/quesat/i.test(s4.built.contextString), false, 'CubeSat context must have ZERO AFTERNET leakage');

  // seq #5: Tell me about your CubeSat structure.
  const s5 = await runPipelineStep(
    'Tell me about your CubeSat structure.',
    'It is a 100x100x340 mm 3U OpenSCAD PETG structural demonstrator.'
  );
  assert.equal(s5.effectiveProject, 'RESOLVE 3U CubeSat');
  assert.equal(groq.selectAdaptiveLength(s5.norm, 'general', 'auto'), 'normal');

  // seq #6: What are your future goals? (immediately after CubeSat!)
  const s6 = await runPipelineStep(
    'What are your future goals?',
    "I'm finishing my EE degree at UET Lahore while targeting AI/backend engineering and a funded MS in Aerospace/Satellite Systems."
  );
  assert.equal(s6.memSnap.activeProject, '', 'Future goals MUST clear sticky CubeSat project lock');
  assert.equal(s6.effectiveProject, '');
  assert.equal(s6.intent, 'career');
  assert.equal(s6.resolved.isFollowUp, false);
  assert.match(s6.built.contextString, /Grounded Career & Master's Study Goals/i);
  assert.match(s6.built.contextString, /NOT confirmed admissions/i);
  assert.equal(groq.selectAdaptiveLength(s6.norm, 'general', 'auto'), 'normal');

  // 2. Unrecognized unknown entity after AFTERNET must break lock cleanly
  turnMgr.memory.resolveQuestion('Explain AFTERNET BLE GATT.');
  assert.equal(turnMgr.getSnapshot().memory.activeProject, 'AFTERNET');
  const unknownReset = detectNonProjectReset('Tell me about your BlorbX structure design.', 'AFTERNET');
  assert.equal(unknownReset.shouldResetProject, true);
  assert.equal(unknownReset.reason, 'unknown_topic_opener');
  const unknownResolvedMem = turnMgr.memory.resolveQuestion('Tell me about your BlorbX structure design.');
  assert.equal(unknownResolvedMem.activeProject, '');
  assert.equal(unknownResolvedMem.isContinuation, false);
  assert.equal(unknownResolvedMem.searchQuery.includes('AFTERNET'), false);

  const sysPrompt = groq.buildSystemPrompt('normal', 'general', '');
  assert.match(sysPrompt, /ZERO FABRICATION ON UNFAMILIAR TERMS/i);
  assert.match(sysPrompt, /Authentic Calibrated Capability/i);

  // 3. Phonetic ASR normalization battery + negative normal-English safety checks
  const normCases = [
    ['Tell me about your Q-sat structure', 'Tell me about your CubeSat structure'],
    ['Explain the Cue sat open scad chassis', 'Explain the CubeSat OpenSCAD chassis'],
    ['Did Cubsat pass Suparco review?', 'Did CubeSat pass SUPARCO review?'],
    ['How did After Net use Laura SX1276?', 'How did AFTERNET use LoRa SX1276?'],
    ['Orbit Zero and UET Lahore demo with Artis Yaskar', 'ORBIT ZERO and UET Lahore demo with Artas Yaskar'],
    ['Can you answer a quick question about queue cute resolve opportunity?', 'Can you answer a quick question about queue cute resolve opportunity?'],
  ];
  for (const [raw, expected] of normCases) {
    assert.equal(normalizeTechnicalTranscript(raw).correctedTranscript, expected);
  }

  // 4. Personality, Working Style & Faith Privacy Boundary
  const styleResults = await ks.search('How do you approach learning and working on engineering projects?', 6);
  assert.ok(styleResults.length > 0);
  assert.equal(
    styleResults.some((c) => c.meta?.privacy === 'personal'),
    false,
    'Working-style retrieval must keep faith-personal paragraph filtered out'
  );
  assert.equal(
    styleResults.some((c) => /working style|learning preferences|development gap/i.test(c.content)),
    true,
    'Section 2 working style / growth mindset must now be retrievable'
  );

  const faithResults = await ks.search('How does your Christian faith shape your engineering values?', 6);
  assert.equal(
    faithResults.some((c) => c.meta?.privacy === 'personal'),
    true,
    'Explicit faith query must still retrieve the personal faith chunk'
  );

  turnMgr.memory.resolveQuestion('Explain AFTERNET.');
  const sSkills = await runPipelineStep(
    'What are your core technical skills?',
    'Python, TypeScript, FastAPI, Next.js, Gemini/Vertex AI, and embedded C/C++ across my projects.'
  );
  assert.equal(sSkills.memSnap.activeProject, '', 'Skills question must clear previous project lock');
  assert.match(sSkills.built.contextString, /Calibrated Technical Skills Inventory/i);
  assert.match(sSkills.built.contextString, /never claim expert or production mastery/i);

  const sStrengths = await runPipelineStep(
    'What are your strengths and weaknesses?',
    'I build end-to-end systems quickly and test thoroughly, while actively tightening formal theory depth.'
  );
  assert.match(sStrengths.built.contextString, /Grounded Personality, Working Style & Growth Mindset/i);

  // 5. Multi-turn follow-up preservation check (5 turns on OpportunityOS must stay locked)
  turnMgr.reset();
  const oppHist = [];
  const oppFollowUps = [
    'Explain OpportunityOS.',
    'How did you implement matching?',
    'Why did you use Gemini?',
    'What were the limitations?',
    'Tell me about the architecture.',
  ];
  for (let i = 0; i < oppFollowUps.length; i++) {
    const q = oppFollowUps[i];
    const memTurn = turnMgr.memory.resolveQuestion(q);
    assert.equal(memTurn.activeProject, 'OpportunityOS', `Turn ${i + 1} (${q}) must stay locked to OpportunityOS`);
    const resCtx = ctx.resolveQueryWithHistory(q, oppHist, turnMgr.getSnapshot().memory);
    assert.equal(resCtx.activeTopic, 'OpportunityOS');
    const g = turnMgr.beginGeneration(q);
    turnMgr.markAnswerReady(q, 'Grounded OpportunityOS reply.', ['Vertex AI'], g.generationId);
    oppHist.push({ role: 'user', content: q }, { role: 'assistant', content: 'Grounded OpportunityOS reply.' });
  }

  // 6. Adaptive length calibration check
  assert.equal(groq.selectAdaptiveLength('What is RAG?', 'general', 'auto'), 'quick');
  assert.equal(groq.selectAdaptiveLength('Tell me about how AFTERNET works offline', 'general', 'auto'), 'normal');
  assert.equal(groq.selectAdaptiveLength('Explain full distributed architecture', 'system_design', 'auto'), 'deep');
  assert.equal(groq.selectAdaptiveLength('What is your name?', 'general', 'auto'), 'quick');
  assert.equal(groq.selectAdaptiveLength('Tell me about your projects.', 'general', 'auto'), 'normal');
  assert.equal(groq.selectAdaptiveLength('What are your future goals?', 'general', 'auto'), 'normal');
  assert.equal(groq.selectAdaptiveLength('Tell me about your CubeSat structure.', 'general', 'auto'), 'normal');
});

test('0° & 180° Transform-Invariant Scroll Math & Rapid Barge-In Anchor Keys', () => {
  const container = { scrollTop: 0, scrollHeight: 2400, clientHeight: 680 };
  const middleWrapper = { offsetTop: 520, offsetParent: container };
  const latestBubble = { offsetTop: 940, offsetParent: middleWrapper };

  const layoutOffset = computeElementOffsetTopWithin(latestBubble, container);
  assert.equal(layoutOffset, 1460, 'offsetParent walk must return invariant 1460px regardless of CSS rotate(180deg)');

  const detached = { offsetTop: 200, offsetParent: null };
  assert.equal(computeElementOffsetTopWithin(detached, container), null);

  const targetTop = computeResponseAnchorScrollTop(layoutOffset, container.scrollHeight, container.clientHeight, 8);
  assert.equal(targetTop, 1452);

  // Near latest answer despite 68dvh bottom spacer -> Read Latest stays hidden
  assert.equal(
    isViewportNearLatestAnswer({
      scrollTop: 1452,
      scrollHeight: 2400,
      clientHeight: 680,
      latestAnswerOffsetTop: 1460,
      tolerance: 120,
    }),
    true
  );

  // Scrolled way up reading older turn -> Read Latest appears
  assert.equal(
    isViewportNearLatestAnswer({
      scrollTop: 320,
      scrollHeight: 2400,
      clientHeight: 680,
      latestAnswerOffsetTop: 1460,
      tolerance: 120,
    }),
    false
  );

  // Rapid barge-in generation keys change monotonically even while isGenerating stays true
  const k1 = resolveScrollAnchorKey({
    isGenerating: true,
    isSolvingCode: false,
    activeGenerationId: 'gen_1',
    latestAssistantId: 'a_0',
  });
  const k2 = resolveScrollAnchorKey({
    isGenerating: true,
    isSolvingCode: false,
    activeGenerationId: 'gen_2',
    latestAssistantId: 'a_0',
  });
  const k3 = resolveScrollAnchorKey({
    isGenerating: true,
    isSolvingCode: false,
    activeGenerationId: 'gen_3',
    latestAssistantId: 'a_0',
  });
  assert.notEqual(k1, k2);
  assert.notEqual(k2, k3);
  assert.equal(k1, 'gen:gen_1');
  assert.equal(k3, 'gen:gen_3');
});

test('Live Groq End-to-End Spot-Check: Zero Quesat/SQLite Hallucination, Identity Crispness & Career Grounding', async (t) => {
  groqKeyManager.reloadKeys();
  if (groqKeyManager.getKeyCount() === 0) {
    t.skip('No Groq API keys configured in .env/settings; skipping live Groq verification.');
    return;
  }
  const repoDataDir = path.join(process.cwd(), 'data');
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ip-live-groq-'));
  const kbSrc = path.join(repoDataDir, 'knowledge_base.json');
  if (fs.existsSync(kbSrc)) {
    fs.copyFileSync(kbSrc, path.join(tmpDataDir, 'knowledge_base.json'));
  }

  const profile = JSON.parse(fs.readFileSync(path.join(repoDataDir, 'profile.json'), 'utf8'));
  const ks = new KnowledgeService(tmpDataDir);
  ks.configure({ pythonPath: 'python', aiProvider: 'groq' });
  const ctx = new ContextBuilder();
  const groq = new GroqService();
  const turnMgr = new ConversationTurnManager();
  turnMgr.onTriggerQuestion = () => {};

  t.after(() => {
    turnMgr.dispose();
    ks.dispose();
    try {
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  await ks.syncProfile(profile, path.join(process.cwd(), 'my_data'));

  const askLive = async (rawPrompt, history) => {
    const norm = normalizeTechnicalTranscript(rawPrompt).correctedTranscript || rawPrompt;
    turnMgr.memory.resolveQuestion(norm);
    const memSnap = turnMgr.getSnapshot().memory;
    const resolved = ctx.resolveQueryWithHistory(norm, history, memSnap);
    const effectiveProject = resolved.activeTopic || '';
    const effectiveMem = effectiveProject ? memSnap : { ...memSnap, activeProject: '', activeTopic: '' };
    const dom = ctx.detectDomain(resolved.searchQuery, { activeTopic: effectiveProject || undefined });
    const hits = await ks.search(resolved.searchQuery, 5, {
      domain: dom,
      activeProject: effectiveProject || undefined,
    });
    const intent = ctx.detectIntent(norm, profile);
    const built = ctx.buildContext(norm, intent, profile, hits, resolved.activeTopic, resolved.isFollowUp, dom);

    const g = turnMgr.beginGeneration(norm, undefined, { rawQuestion: rawPrompt });
    const resp = await groq.generateResponse(norm, built.contextString, profile, undefined, 'medium', history, {
      interviewDomain: dom,
      activeProject: effectiveProject,
      memorySnapshot: effectiveMem,
      generationId: g.generationId,
    });
    turnMgr.markAnswerReady(norm, resp.response, resp.glanceAnchors || [], g.generationId);
    return resp;
  };

  const liveHistory = [];

  // 1. Name should be crisp & human (< 65 words), never a project dump
  const rName = await askLive('What is your name?', liveHistory);
  assert.match(rName.response, /Artas Yaskar/i);
  assert.ok(rName.response.split(/\s+/).length <= 65, `Name response too long: ${rName.response}`);
  liveHistory.push({ role: 'user', content: 'What is your name?' }, { role: 'assistant', content: rName.response });

  // 2. Seed AFTERNET turn in conversation history
  liveHistory.push(
    { role: 'user', content: 'Can you explain your idea about AFTERNET?' },
    { role: 'assistant', content: 'AFTERNET relays offline emergency SOS packets over BLE GATT and stores them in Room SQLite with ECDSA P-256.' }
  );
  turnMgr.memory.resolveQuestion('Can you explain your idea about AFTERNET?');

  // 3. Immediately ask "Tell me about your Quesat structure design."
  const rQuesat = await askLive('Tell me about your Quesat structure design.', liveHistory);
  assert.match(rQuesat.response, /CubeSat|OpenSCAD|3U|PETG|100/i);
  assert.equal(
    /\/quesat|Room SQLite|SOS packet|flight[- ]?qualified/i.test(rQuesat.response),
    false,
    `Hallucination leaked into CubeSat answer: ${rQuesat.response}`
  );
  liveHistory.push(
    { role: 'user', content: 'Tell me about your CubeSat structure design.' },
    { role: 'assistant', content: rQuesat.response }
  );

  // 4. Immediately ask "What are your future goals?"
  const rGoals = await askLive('What are your future goals?', liveHistory);
  assert.match(rGoals.response, /Master|Aerospace|Satellite|AI|Backend|UET/i);
  assert.equal(
    /Room SQLite|\/quesat|admitted to UIUC/i.test(rGoals.response),
    false,
    `Goals answer leaked wrong context or unconfirmed claim: ${rGoals.response}`
  );
});
