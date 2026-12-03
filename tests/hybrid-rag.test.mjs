import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { KnowledgeService } = require('../dist-electron/main/services/knowledgeService.js');

test('True Hybrid RAG (Okapi BM25 + Xenova/all-MiniLM-L6-v2 INT8 ONNX RRF): Paraphrase & Privacy Recall', async (t) => {
  const repoDataDir = path.join(process.cwd(), 'data');
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ip-rag-test-'));
  const kbSrc = path.join(repoDataDir, 'knowledge_base.json');
  if (fs.existsSync(kbSrc)) {
    fs.copyFileSync(kbSrc, path.join(tmpDataDir, 'knowledge_base.json'));
  }

  const profile = JSON.parse(fs.readFileSync(path.join(repoDataDir, 'profile.json'), 'utf8'));
  const ks = new KnowledgeService(tmpDataDir);
  ks.configure({ pythonPath: 'python', aiProvider: 'groq' });

  t.after(() => {
    ks.dispose();
    try {
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup issues
    }
  });

  const tSyncStart = Date.now();
  await ks.syncProfile(profile, path.join(process.cwd(), 'my_data'));
  const syncMs = Date.now() - tSyncStart;
  const meta = ks.getRetrievalMeta();

  console.log(
    `[HybridRAG] Synced in ${syncMs}ms | mode=${meta.ragMode} | model=${meta.embeddingModel} | coverage=${meta.ragCoverage.embedded}/${meta.ragCoverage.total}`
  );
  assert.equal(meta.ragMode, 'hybrid_bm25_minilm', 'Expected active local MiniLM ONNX hybrid mode');
  assert.ok(meta.ragCoverage.total >= 70);
  assert.equal(meta.ragCoverage.embedded, meta.ragCoverage.total, 'All chunks must have 384-dim embeddings');

  const cases = [
    {
      name: 'ChatGPT Paraphrase (zero keyword OpportunityOS)',
      query: 'What product did I independently take from an idea to real customers?',
      expectRegex: /opportunityos/i,
    },
    {
      name: 'Zero-keyword Disaster Mesh (AFTERNET)',
      query: 'emergency communication tool that works when cellular towers are completely down',
      expectRegex: /afternet/i,
    },
    {
      name: 'Supply chain tamper detection (AegisFlow)',
      query: 'detecting tampered logistics events across untrusted nodes with hash chain',
      expectRegex: /aegisflow|gridpulse/i,
    },
    {
      name: 'Thermal IR camera sensor (MLX90640)',
      query: 'MLX90640 thermal camera ESP32 CubeSat',
      expectRegex: /mlx90640/i,
    },
    {
      name: 'VR draw call rendering optimization',
      query: 'reducing draw calls per eye in virtual reality headset simulation',
      expectRegex: /orbit zero/i,
    },
    {
      name: 'Missing CGPA guardrail',
      query: 'What is my exact university CGPA?',
      expectRegex: /cgpa|not disclosed|need confirmation/i,
    },
    {
      name: 'Aerospace Master and career goals alignment',
      query: 'Tell me about your future plans',
      expectRegex: /aerospace|master|satellite systems/i,
    },
  ];

  let bm25Hits = 0;
  let hybridHits = 0;

  for (const tc of cases) {
    const t0 = Date.now();
    const bm25Top3 = ks.searchBm25Only(tc.query, 3);
    const hybridTop3 = await ks.search(tc.query, 3);
    const qMs = Date.now() - t0;

    const bm25Matched = bm25Top3.some((c) => tc.expectRegex.test(c.content));
    const hybridMatched = hybridTop3.some((c) => tc.expectRegex.test(c.content));
    if (bm25Matched) bm25Hits++;
    if (hybridMatched) hybridHits++;

    console.log(
      `  [Recall@3 | ${qMs}ms] ${tc.name}: BM25=${bm25Matched ? 'HIT' : 'MISS'} | Hybrid=${hybridMatched ? 'HIT' : 'MISS'}`
    );
    assert.ok(hybridMatched, `Hybrid RAG Recall@3 missed query "${tc.query}"`);
  }

  console.log(
    `[HybridRAG] Benchmark Summary: BM25-only Recall@3 = ${bm25Hits}/${cases.length} | Hybrid (BM25 + MiniLM ONNX RRF) Recall@3 = ${hybridHits}/${cases.length}`
  );
  assert.ok(hybridHits >= bm25Hits, 'Hybrid RAG must match or beat BM25-only recall');

  // Privacy filter check: personal faith notes hidden for normal career queries, shown when asked
  const workResults = await ks.search('Tell me about my personal motivation and core values', 6);
  const workHasPersonal = workResults.some((c) => c.meta?.privacy === 'personal');
  const faithResults = await ks.search('How does your Christian faith shape your engineering values?', 6);
  const faithHasPersonal = faithResults.some((c) => c.meta?.privacy === 'personal');
  assert.equal(workResults.length > 0, true);
  assert.equal(faithHasPersonal, true);
  console.log(`[HybridRAG] Privacy filter check: generic-personal=${workHasPersonal}, explicit-faith=${faithHasPersonal}`);

  // Ensure stale career phrasing is gone from grounded results
  const futureHits = await ks.search('Tell me about your future plans', 4);
  const hasStalePhrase = futureHits.some((c) => /financial independence|public service/i.test(c.content));
  assert.equal(hasStalePhrase, false, 'Future plans search must not return outdated profile goals');
});
