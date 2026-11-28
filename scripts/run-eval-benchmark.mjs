/**
 * InterviewPilot v3.4 — Measured Evaluation & Resource Benchmark Runner (`npm run eval`)
 *
 * Runs deterministic instrumented probes across all 12 conversational, acoustic,
 * incremental ASR, memory, quality coaching, and grounding scenarios, optionally runs
 * 1 real Groq streaming latency probe when an API key is configured, and saves exact
 * measured results to `data/v34_eval_report.json`.
 */

import fs from 'node:fs';
import path from 'node:path';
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
const { groqKeyManager } = require('../dist-electron/main/services/groqKeyManager.js');
const { isInterviewerBackchannel } = require('../dist-electron/shared/speechClassifier.js');

const ROOT = path.resolve(import.meta.dirname, '..');
const REPORT_PATH = path.join(ROOT, 'data', 'v34_eval_report.json');

function loadGroqApiKey() {
  if (process.env.GROQ_API_KEY?.trim()) return process.env.GROQ_API_KEY.trim();
  try {
    const settingsPath = path.join(ROOT, 'data', 'settings.json');
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
      const keys = Array.isArray(parsed.groqApiKeys) ? parsed.groqApiKeys : [];
      if (keys[0]?.trim()) return String(keys[0]).trim();
      if (parsed.groqApiKey?.trim()) return String(parsed.groqApiKey).trim();
    }
  } catch {
    // ignore settings read errors
  }
  return groqKeyManager.getActiveKey() || '';
}

async function runLiveGroqProbe(apiKey) {
  if (!apiKey) {
    return {
      executed: false,
      label: 'LIVE_GROQ_API',
      reason: 'No GROQ_API_KEY env var or data/settings.json key present in this test run.',
    };
  }

  const startedAt = performance.now();
  let firstTokenAt = 0;
  let totalChars = 0;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);

  try {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: 'openai/gpt-oss-120b',
        stream: true,
        max_tokens: 80,
        temperature: 0.2,
        messages: [
          {
            role: 'user',
            content: 'In one concise sentence, define retrieval-augmented generation.',
          },
        ],
      }),
    });

    if (!res.ok || !res.body) {
      return {
        executed: false,
        label: 'LIVE_GROQ_API',
        reason: `HTTP ${res.status} from Groq API`,
      };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      if (!firstTokenAt && chunk.includes('"content"')) {
        firstTokenAt = performance.now();
      }
      totalChars += chunk.length;
    }

    const totalMs = Math.round(performance.now() - startedAt);
    return {
      executed: true,
      label: 'LIVE_GROQ_API',
      model: 'openai/gpt-oss-120b',
      firstTokenLatencyMs: firstTokenAt ? Math.round(firstTokenAt - startedAt) : totalMs,
      totalLatencyMs: totalMs,
      streamBytesReceived: totalChars,
    };
  } catch (err) {
    return {
      executed: false,
      label: 'LIVE_GROQ_API',
      reason: err?.message || String(err),
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function main() {
  const wallStart = performance.now();
  const scenarios = [];
  const mgr = new ConversationTurnManager();
  const adb = new AdbBridgeService();
  const triggered = [];
  mgr.onTriggerQuestion = (q, meta) => triggered.push({ q, meta, atMs: performance.now() });

  try {
    // Probe 1 & 2: Speaker attribution + Candidate non-interruption
    const speakerCases = [
      ['Walk me through OpportunityOS matching.', 'interviewer_loopback', 'INTERVIEWER'],
      ['I built OpportunityOS with Vertex AI embeddings and Gemini ranking.', 'microphone', 'CANDIDATE'],
      ['For packets I used ECDSA P-256 signatures across peers.', 'microphone', 'CANDIDATE'],
      ['maybe latency', 'interviewer_loopback', 'UNCERTAIN'],
    ];
    mgr.ingestUtterance(speakerCases[0][0], speakerCases[0][1], {
      deviceName: 'Realtek Loopback',
      startMs: 1000,
      endMs: 2500,
    });
    mgr.markAnswerReady(
      speakerCases[0][0],
      'I built OpportunityOS with Vertex AI embeddings and Gemini ranking.',
      ['Vertex AI embeddings', 'Gemini ranking'],
      'gen_1'
    );
    let falseTriggerCount = 0;
    const decCand1 = mgr.ingestUtterance(speakerCases[1][0], speakerCases[1][1], {
      startMs: 3000,
      endMs: 5000,
    });
    if (decCand1.triggered) falseTriggerCount++;
    const decCand2 = mgr.ingestUtterance(speakerCases[2][0], speakerCases[2][1], {
      startMs: 5200,
      endMs: 7000,
    });
    if (decCand2.triggered) falseTriggerCount++;

    const uncertainAttr = new SpeakerAttributionService().attributeUtterance({
      text: speakerCases[3][0],
      channel: 'interviewer_loopback',
      startMs: 7500,
      endMs: 7900,
    });

    const speakerCorrect = [
      triggered[0]?.meta?.generationId === 'gen_1',
      decCand1.speaker === 'CANDIDATE',
      decCand2.speaker === 'CANDIDATE',
      uncertainAttr.speaker === 'UNCERTAIN',
    ].filter(Boolean).length;
    const speakerAttributionAccuracyPct = Math.round((speakerCorrect / speakerCases.length) * 100);
    scenarios.push({ id: 1, name: 'Interviewer loopback attribution', passed: triggered.length === 1 });
    scenarios.push({
      id: 2,
      name: 'Candidate long answer zero false triggers',
      passed: falseTriggerCount === 0,
    });

    // Probe 3: Acoustic & Textual Echo Suppression
    const refPcm = new Float32Array(2000);
    const micBleedPcm = new Float32Array(2000);
    for (let i = 0; i < 2000; i++) refPcm[i] = Math.sin(i * 0.05) + 0.3 * Math.cos(i * 0.13);
    for (let i = 100; i < 2000; i++) micBleedPcm[i] = refPcm[i - 100] * 0.55;
    const bleedCorr = computeAcousticEchoCorrelation(micBleedPcm, refPcm, 250);

    const attrSvc = new SpeakerAttributionService();
    const echoSamples = [
      'Walk me through OpportunityOS architecture',
      'how your RAG pipeline prevents hallucinations',
      'why did you choose SQLite over Postgres',
    ];
    let echoSuppressed = 0;
    for (let i = 0; i < echoSamples.length; i++) {
      attrSvc.attributeUtterance({
        text: echoSamples[i],
        channel: 'interviewer_loopback',
        startMs: 10000 + i * 5000,
        endMs: 11800 + i * 5000,
      });
      const r = attrSvc.attributeUtterance({
        text: echoSamples[i],
        channel: 'microphone',
        startMs: 12100 + i * 5000,
        endMs: 13200 + i * 5000,
      });
      if (r.isAcousticEcho && r.speaker === 'SYSTEM_AUDIO') echoSuppressed++;
    }
    const echoSuppressionRatePct = Math.round((echoSuppressed / echoSamples.length) * 100);
    scenarios.push({
      id: 3,
      name: 'Acoustic & textual echo suppression',
      passed: echoSuppressionRatePct === 100 && bleedCorr >= 0.7,
    });

    // Probe 4: Barge-In detection + generation fencing
    const tBarge0 = performance.now();
    const bargeDec = mgr.ingestUtterance(
      'Wait, hold on, why did you choose SQLite instead of PostgreSQL?',
      'microphone',
      { startMs: 8500, endMs: 10500 }
    );
    const bargeInInterruptMs = Number((performance.now() - tBarge0).toFixed(3));
    const lateGen1Commit = mgr.markAnswerReady(
      speakerCases[0][0],
      'STALE_GEN1_OVERWRITE',
      ['Stale'],
      'gen_1'
    );
    const staleGenerationOverwriteCount = lateGen1Commit ? 1 : 0;
    const bargeInDetectionSuccessRatePct = bargeDec.isBargeIn && bargeDec.triggered ? 100 : 0;
    scenarios.push({
      id: 4,
      name: 'Mid-answer barge-in & generation fencing',
      passed:
        bargeInDetectionSuccessRatePct === 100 &&
        staleGenerationOverwriteCount === 0 &&
        !mgr.isActiveGeneration('gen_1'),
    });

    // Probe 5: Contextual Backchannels
    const nodList = ['mm-hmm', 'interesting', 'go ahead', 'okay cool'];
    const backchannelOk =
      nodList.every((n) => isInterviewerBackchannel(n) === true) &&
      isInterviewerBackchannel('Okay, then why did you choose SQLite?') === false;
    scenarios.push({ id: 5, name: 'Contextual backchannel filtering', passed: backchannelOk });

    // Probe 6: Explicit UNCERTAIN hold buffer (never drops short ambiguous audio silently)
    const decUncertain = mgr.ingestUtterance(speakerCases[3][0], speakerCases[3][1], {
      startMs: 12000,
      endMs: 12400,
    });
    scenarios.push({
      id: 6,
      name: 'UNCERTAIN short speech hold buffer',
      passed:
        decUncertain.speaker === 'UNCERTAIN' &&
        decUncertain.triggered === false &&
        mgr.getSnapshot().uncertainPendingText === 'maybe latency',
    });

    // Probe 7: Rolling boundary dedup + Incremental states + WER
    const dedup = deduplicateRollingBoundary(
      'I used BLE GATT services to advertise packets',
      'to advertise packets across offline peers'
    );
    const incSvc = new IncrementalTranscriptService();
    const sInterim = incSvc.ingestInterim('interviewer_loopback', 'How did you implement', 100, 'INTERVIEWER');
    const sStable = incSvc.ingestInterim(
      'interviewer_loopback',
      'How did you implement matching logic',
      700,
      'INTERVIEWER'
    );
    const sRevised = incSvc.ingestFinal('interviewer_loopback', 'Why did you implement matching logic', {
      speaker: 'INTERVIEWER',
      confidence: 0.9,
      isAcousticEcho: false,
      channel: 'interviewer_loopback',
      startMs: 100,
      endMs: 1500,
      reason: 'rev',
    });
    const syntheticWerPct = Number(
      (
        computeWordErrorRate(
          'explain how SQLite handles local offline persistence',
          'explain how SQLite handles local offline persistence'
        ) * 100
      ).toFixed(2)
    );
    scenarios.push({
      id: 7,
      name: 'Rolling boundary dedup & incremental ASR states',
      passed:
        dedup.overlapWordsRemoved === 3 &&
        sInterim.state === 'INTERIM' &&
        !sInterim.shouldTriggerGeneration &&
        sStable.state === 'STABLE' &&
        sRevised.state === 'REVISED',
    });

    // Probe 8: 4-Turn Follow-up Memory
    const memMgr = new ConversationTurnManager();
    memMgr.onTriggerQuestion = () => {};
    const ctxB = new ContextBuilder();
    const chain = [
      ['Explain OpportunityOS', 'OpportunityOS uses Vertex AI embeddings.'],
      ['How did you implement matching?', 'Matching combines vector similarity and Gemini ranking.'],
      ['Why did you use Gemini?', 'Gemini handled rubric scoring and SOP synthesis.'],
      ['What were the limitations?', 'Quota limits and cold-start latency were the main limits.'],
    ];
    let memRetained = 0;
    const hist = [];
    for (let i = 0; i < chain.length; i++) {
      const [q, a] = chain[i];
      const res = ctxB.resolveQueryWithHistory(q, hist, memMgr.getSnapshot().memory);
      if (i === 0 || res.activeTopic === 'OpportunityOS') memRetained++;
      const g = memMgr.beginGeneration(q);
      memMgr.markAnswerReady(q, a, [`A${i}`], g.generationId);
      hist.push({ role: 'user', content: q }, { role: 'assistant', content: a });
    }
    memMgr.dispose();
    const multiTurnMemoryRetentionPct = Math.round((memRetained / chain.length) * 100);
    scenarios.push({
      id: 8,
      name: 'Multi-turn 4-turn follow-up memory retention',
      passed: multiTurnMemoryRetentionPct === 100,
    });

    // Probe 9: Categorized Evidence & Ownership Boundary
    const evCases = [
      [classifyEvidenceSource('my_data_resume', 'resume.pdf'), 'resume', 'candidate_owned'],
      [classifyEvidenceSource('my_data_portfolio', 'projects.md'), 'project_dossier', 'candidate_owned'],
      [classifyEvidenceSource('screen_context', 'OCR'), 'screen_context', 'observed_on_screen'],
      [classifyEvidenceSource('vscode_api', 'editor.ts'), 'source_code_inspection', 'observed_on_screen'],
      [classifyEvidenceSource('conversation_history', 'Turn 2'), 'conversation_history', 'conversational_context'],
    ];
    const evHits = evCases.filter(
      ([got, cat, own]) => got.evidenceCategory === cat && got.ownershipBoundary === own
    ).length;
    const evidenceCategorizationAccuracyPct = Math.round((evHits / evCases.length) * 100);
    const checker = new ClaimCheckService({ getApiKey: () => '' });
    const claimCheck = await checker.verify(
      'Tell me about OpportunityOS prize',
      'I won $50,000 first prize personally.',
      'Shared $50,000 pool among 15 runner-up winners.',
      { generationId: 'gen_eval', evidenceSources: [{ source: 'my_data_portfolio', excerpt: '1 of 15' }] }
    );
    scenarios.push({
      id: 9,
      name: 'Categorized evidence & ownership boundaries',
      passed:
        evidenceCategorizationAccuracyPct === 100 &&
        claimCheck.overallStatus === 'UNSUPPORTED' &&
        claimCheck.generationId === 'gen_eval',
    });

    // Probe 10: Adaptive Length Selection
    const groqSvc = new GroqService();
    const lenCases = [
      [groqSvc.selectAdaptiveLength('What is RAG?', 'general', 'auto'), 'quick'],
      [groqSvc.selectAdaptiveLength('Tell me about how AFTERNET works offline', 'general', 'auto'), 'normal'],
      [
        groqSvc.selectAdaptiveLength(
          'Walk me through the architecture and tradeoffs of OpportunityOS',
          'system_design',
          'auto'
        ),
        'deep',
      ],
      [groqSvc.selectAdaptiveLength('Explain full system design', 'system_design', 'quick'), 'quick'],
    ];
    const lenHits = lenCases.filter(([got, exp]) => got === exp).length;
    const adaptiveLengthAccuracyPct = Math.round((lenHits / lenCases.length) * 100);
    scenarios.push({
      id: 10,
      name: 'Adaptive answer length selection',
      passed: adaptiveLengthAccuracyPct === 100,
    });

    // Probe 11: 7-Dimension Quality Coach
    const coach = new AnswerQualityCoachService();
    const qEval = coach.evaluateSpokenAnswer({
      question: 'Why did you use SQLite instead of PostgreSQL?',
      spokenAnswer: 'Yeah SQLite is good and I used it there.',
      targetLength: 'normal',
    });
    const qualityCoachPassed = qEval.missingEvidence.length > 0 && qEval.incorrectStatements.length === 0;
    scenarios.push({ id: 11, name: '7-dimension Answer Quality Coach', passed: qualityCoachPassed });

    // Probe 12: ADB bridge & Reset resilience
    await adb.resolveAdbPath();
    mgr.reset();
    const adbClean = Array.isArray(adb.getDevices()) && mgr.getSnapshot().turnCount === 0;
    scenarios.push({ id: 12, name: 'ADB bridge & clean state reset', passed: adbClean });

    // Optional live Groq latency probe
    const groqKey = loadGroqApiKey();
    const liveGroqProbe = await runLiveGroqProbe(groqKey);

    const memUsage = process.memoryUsage();
    const wallTimeMs = Number((performance.now() - wallStart).toFixed(2));
    const passedCount = scenarios.filter((s) => s.passed).length;

    const report = {
      version: '3.4',
      generatedAt: new Date().toISOString(),
      measurementScope: {
        SIMULATED_INTEGRATION:
          'Deterministic Node.js probes executed directly against compiled dist-electron/main/services/*.js modules.',
        LIVE_GROQ_API: liveGroqProbe.executed
          ? 'Real streaming completion request to api.groq.com.'
          : 'Not executed or unavailable in offline/keyless environment; zero numbers fabricated.',
        PHYSICAL_DESKTOP_PENDING:
          'Live Windows 11 WASAPI speaker acoustics + Realme Android ADB real-room test still requires interactive execution via scripts/verify-desktop-e2e.ps1.',
      },
      summary: {
        scenariosPassed: passedCount,
        scenariosTotal: scenarios.length,
        speakerAttributionAccuracyPct,
        echoSuppressionRatePct,
        acousticBleedCorrelation: bleedCorr,
        falseTriggerCount,
        bargeInDetectionSuccessRatePct,
        bargeInInterruptMs,
        staleGenerationOverwriteCount,
        boundaryDeduplicationOverlapRemoved: dedup.overlapWordsRemoved,
        syntheticWerPct,
        multiTurnMemoryRetentionPct,
        adaptiveLengthAccuracyPct,
        evidenceCategorizationAccuracyPct,
        qualityCoachPassed,
      },
      liveGroqProbe,
      processMetrics: {
        rssMb: Number((memUsage.rss / (1024 * 1024)).toFixed(2)),
        heapUsedMb: Number((memUsage.heapUsed / (1024 * 1024)).toFixed(2)),
        wallTimeMs,
      },
      scenarios: scenarios.sort((a, b) => a.id - b.id),
    };

    fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), 'utf-8');

    console.log(
      `[Eval v3.4] ${passedCount}/${scenarios.length} scenarios passed in ${wallTimeMs}ms | ` +
        `Barge-In: ${bargeInDetectionSuccessRatePct}% (${bargeInInterruptMs}ms) | ` +
        `Echo Suppression: ${echoSuppressionRatePct}% | Memory Retention: ${multiTurnMemoryRetentionPct}% | ` +
        `RSS: ${report.processMetrics.rssMb} MB`
    );
    console.log(`[Eval v3.4] Report saved to ${REPORT_PATH}`);
    if (passedCount !== scenarios.length) {
      process.exitCode = 1;
    }
  } finally {
    adb.stopWatchdog();
    mgr.dispose();
  }
}

await main();
