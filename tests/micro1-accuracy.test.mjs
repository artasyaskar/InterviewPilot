import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ContextBuilder } = require('../dist-electron/main/services/contextBuilder.js');
const { KnowledgeService } = require('../dist-electron/main/services/knowledgeService.js');
const { ConversationTurnManager } = require('../dist-electron/main/services/conversationTurnManager.js');
const { GroqKeyManager } = require('../dist-electron/main/services/groqKeyManager.js');
const { GroqService } = require('../dist-electron/main/services/groqService.js');

test('Micro1 Real-World Accuracy, Domain Lock, Multi-Turn & Attribution Suite', async (t) => {
  const repoDataDir = path.join(process.cwd(), 'data');
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ip-micro1-test-'));
  const kbSrc = path.join(repoDataDir, 'knowledge_base.json');
  if (fs.existsSync(kbSrc)) {
    fs.copyFileSync(kbSrc, path.join(tmpDataDir, 'knowledge_base.json'));
  }
  const profile = JSON.parse(fs.readFileSync(path.join(repoDataDir, 'profile.json'), 'utf8'));
  const ks = new KnowledgeService(tmpDataDir);
  ks.configure({ pythonPath: 'python', aiProvider: 'groq' });
  await ks.syncProfile(profile, path.join(process.cwd(), 'my_data'));

  const ctx = new ContextBuilder();
  const turnMgr = new ConversationTurnManager();
  const triggered = [];
  turnMgr.onTriggerQuestion = (q, meta) => triggered.push({ q, meta });

  t.after(() => {
    turnMgr.dispose();
    ks.dispose();
    try {
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  });

  // 1. "How did you resolve that frontend state bug?" must NOT hijack to RESOLVE 3U CubeSat
  const qResolveBug = 'How did you resolve that frontend state bug?';
  const r1 = ctx.resolveQueryWithHistory(qResolveBug, [], turnMgr.getSnapshot().memory);
  assert.notEqual(r1.activeTopic, 'RESOLVE 3U CubeSat', 'English verb "resolve" must never trigger CubeSat');
  const dom1 = ctx.detectDomain(qResolveBug, { activeTopic: r1.activeTopic });
  assert.equal(dom1, 'frontend');
  const chunks1 = await ks.search(r1.searchQuery, 5, { domain: dom1, activeProject: r1.activeTopic });
  const built1 = ctx.buildContext(qResolveBug, 'technical', profile, chunks1, r1.activeTopic, r1.isFollowUp, dom1);
  assert.equal(
    /\bcubesat\b|\besp32\b|\blora\b|\bspace_embedded\b/i.test(built1.contextString),
    false,
    'Frontend context must contain ZERO CubeSat/ESP32 contamination'
  );

  // 2. 6-Turn OpportunityOS Deep Dive (turns 1..6 must stay locked on OpportunityOS with zero ESP32 leaks)
  const oppTurns = [
    ['Tell me about OpportunityOS.', 'I built OpportunityOS in under 20 days using Next.js, TypeScript, Firestore, and Gemini.'],
    ['How did you build the frontend?', 'I used Next.js with TypeScript, Tailwind CSS, and typed component state.'],
    ['How did you resolve latency issues?', 'I pre-structured profile records in Firestore so Vertex AI matching stayed responsive.'],
    ['What state management did you use?', 'Local React state with typed hooks and optimistic Firestore updates.'],
    ['How did you handle Gemini matching?', 'Structured prompts ranked eligibility gaps against each normalized student vault.'],
    ['What would you improve next?', 'Adding asynchronous batch ranking and stricter caching for repeat scholarship queries.'],
  ];
  const oppHistory = [];
  for (let i = 0; i < oppTurns.length; i++) {
    const [q, a] = oppTurns[i];
    const memSnap = turnMgr.getSnapshot().memory;
    const resolved = ctx.resolveQueryWithHistory(q, oppHistory, memSnap);
    assert.equal(resolved.activeTopic, 'OpportunityOS', `Turn ${i + 1} drifted from OpportunityOS -> ${resolved.activeTopic}`);

    const dom = ctx.detectDomain(resolved.searchQuery, { activeTopic: resolved.activeTopic });
    const hits = await ks.search(resolved.searchQuery, 5, { domain: dom, activeProject: 'OpportunityOS' });
    const built = ctx.buildContext(q, ctx.detectIntent(resolved.searchQuery, profile), profile, hits, resolved.activeTopic, resolved.isFollowUp, dom);
    assert.equal(
      /\besp32\b|\bcubesat\b|\blora\s*sx1276\b/i.test(built.contextString),
      false,
      `Turn ${i + 1} ("${q}") leaked hardware terms into OpportunityOS context`
    );

    const g = turnMgr.beginGeneration(q);
    turnMgr.markAnswerReady(q, a, ['Next.js + TS', 'Firestore vault', 'Gemini matching'], g.generationId);
    oppHistory.push({ role: 'user', content: q }, { role: 'assistant', content: a });
  }
  assert.ok(turnMgr.getSnapshot().memory.technicalDecisions.length <= 10);

  // 3. Switching from Hardware -> Software clears stale ESP32/LoRa memory cleanly
  const switchMgr = new ConversationTurnManager();
  switchMgr.onTriggerQuestion = () => {};
  const gHw = switchMgr.beginGeneration('Explain ESP32 and LoRa SX1276 on the RESOLVE 3U CubeSat.');
  switchMgr.markAnswerReady(
    'Explain ESP32 and LoRa SX1276 on the RESOLVE 3U CubeSat.',
    'ESP32 handles deterministic OBC telemetry and LoRa SX1276 handles links.',
    ['ESP32 OBC', 'LoRa SX1276'],
    gHw.generationId
  );
  assert.ok(switchMgr.getSnapshot().memory.technicalDecisions.includes('ESP32'));
  switchMgr.memory.resolveQuestion('Now let us talk about OpportunityOS instead.');
  assert.equal(switchMgr.getSnapshot().memory.activeProject, 'OpportunityOS');
  assert.equal(
    switchMgr.getSnapshot().memory.technicalDecisions.includes('ESP32'),
    false,
    'Switching project must clear previous hardware stack terms'
  );
  switchMgr.dispose();

  // 4. Passive Screen Context Role Auto-Lock (micro1 Frontend window)
  const genericQ = 'Walk me through your best architecture decision.';
  const domFromScreen = ctx.detectDomain(genericQ, {
    screenContextText: 'micro1 Interview — Senior Frontend Engineer (React, Next.js, TypeScript)',
  });
  assert.equal(domFromScreen, 'frontend');
  const screenChunks = await ks.search(genericQ, 5, { domain: domFromScreen });
  const builtScreen = ctx.buildContext(genericQ, 'general', profile, screenChunks, undefined, false, domFromScreen);
  assert.equal(/\bcubesat\b|\besp32\b/i.test(builtScreen.contextString), false);

  // 5. Dual-Channel Micro1 Speaker Attribution: candidate speaking clarifying questions MUST be ignored!
  const mic1Mgr = new ConversationTurnManager();
  const mic1Triggers = [];
  mic1Mgr.onTriggerQuestion = (q, meta) => mic1Triggers.push({ q, meta });

  const qMicro1 = mic1Mgr.ingestUtterance(
    'How did you manage React component state in OpportunityOS?',
    'interviewer_loopback'
  );
  assert.equal(qMicro1.speaker, 'INTERVIEWER');
  assert.equal(qMicro1.triggered, true);
  assert.equal(mic1Triggers.length, 1);

  // Speaker bleed echo from laptop speakers into microphone -> suppressed
  const echoMic = mic1Mgr.ingestUtterance(
    'How did you manage React state in OpportunityOS?',
    'microphone'
  );
  assert.equal(echoMic.isAcousticEcho, true);
  assert.equal(echoMic.triggered, false);

  // Artas asks a clarifying question or thinks aloud on mic while loopback is active -> IGNORED as CANDIDATE
  const artasClarify = mic1Mgr.ingestUtterance(
    'Wait, do you want me to explain the React hooks or the Firestore schema?',
    'microphone'
  );
  assert.equal(artasClarify.speaker, 'CANDIDATE');
  assert.equal(artasClarify.triggered, false);

  const artasThinkAloud = mic1Mgr.ingestUtterance(
    'So why did I choose Next.js App Router here?',
    'microphone'
  );
  assert.equal(artasThinkAloud.speaker, 'CANDIDATE');
  assert.equal(artasThinkAloud.triggered, false);
  assert.equal(mic1Triggers.length, 1, 'Candidate mic speech must never trigger HUD in dual-channel mode');

  // 6. Micro1 Loopback Lead-In Coalescing ("That makes sense." + actual question)
  const leadIn = mic1Mgr.ingestUtterance("That's a really interesting approach.", 'interviewer_loopback', {
    startMs: 10_000,
    endMs: 10_500,
  });
  assert.equal(leadIn.triggered, false);
  assert.equal(leadIn.isUncertain, true);

  const followQ = mic1Mgr.ingestUtterance(
    'How do you prevent unnecessary re-renders in React?',
    'interviewer_loopback',
    { startMs: 11_100, endMs: 12_000 }
  );
  assert.equal(followQ.triggered, true);
  assert.match(followQ.extractedQuestion || '', /interesting approach.*prevent unnecessary re-renders/i);
  assert.equal(mic1Triggers.length, 2);
  mic1Mgr.dispose();

  // 7. GroqKeyManager True Round-Robin & Fallback Chain + Confident Persona Check
  const pool = new GroqKeyManager();
  pool.reloadKeys('gsk_test_key_alpha_111111111,gsk_test_key_bravo_222222222,gsk_test_key_charlie_33333,gsk_test_key_delta_4444444');
  const poolCount = pool.getKeyCount();
  const seq = Array.from({ length: poolCount + 1 }, () => pool.getActiveKey());
  const uniqueCycle = new Set(seq.slice(0, poolCount));
  assert.equal(uniqueCycle.size, poolCount, 'Expected true round-robin across every key in pool');
  assert.equal(seq[0], seq[poolCount], 'Round-robin should wrap back to initial key cleanly');

  const groqSvc = new GroqService();
  assert.ok(groqSvc.getFallbackChain().includes('llama-3.3-70b-versatile'));

  const frontendSysPrompt = groqSvc.buildSystemPrompt('Around 75-110 words', 'frontend', 'OpportunityOS');
  assert.equal(/personal knowledge base/i.test(frontendSysPrompt), false);
  assert.equal(/\bcubesat\b|\besp32\b|\blora\b/i.test(frontendSysPrompt), false);

  // 8. Hardware domain still triggers & retrieves CubeSat when genuinely asked
  const hwQ = 'Walk me through the ESP32 and LoRa SX1276 architecture in the RESOLVE 3U CubeSat.';
  const domHw = ctx.detectDomain(hwQ);
  assert.equal(domHw, 'hardware_space');
  const hwChunks = await ks.search(hwQ, 4, { domain: domHw, activeProject: 'RESOLVE 3U CubeSat' });
  assert.ok(hwChunks.some((c) => /cubesat|esp32|sx1276/i.test(c.content)));
  const hwSysPrompt = groqSvc.buildSystemPrompt('Around 75-110 words', domHw, 'RESOLVE 3U CubeSat');
  assert.match(hwSysPrompt, /educational demonstrator/i);

  console.log('[Micro1AccuracyTest] All 8 real-world scenarios passed cleanly!');
});
