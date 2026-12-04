import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ClaimCheckService } = require('../dist-electron/main/services/claimCheckService.js');
const { groqKeyManager } = require('../dist-electron/main/services/groqKeyManager.js');

const EVIDENCE = `
OpportunityOS: Solo-built by Artas Yaskar in under 20 days (July 2026); 100+ reported users and $1,017.78 reported revenue; 1 of 15 Runner-Up winners (Top 25 out of 26,000+ entries) sharing a $50,000 prize pool.
RESOLVE CubeSat: Educational 3U CubeSat tabletop/PETG demonstrator (not flight-qualified); ESP32 OBC, Raspberry Pi 5 payload computer, LoRa SX1276 RF link. ICMAC 2027 paper is planned.
RF Classifier: Demonstrated ~94% confidence on a single live QPSK example (experimental, not overall model accuracy).
AFTERNET: Offline Android BLE GATT mesh + FastAPI desktop prototype (81/81 tests passing across Realme and Itel); uses ECDSA P-256 packet signatures; SQLite database encryption at rest and full E2E encryption are NOT implemented.
ORBIT ZERO: WebXR Quest UI prototype tuned to 39-50 draw calls/eye on Meta IWER virtual emulation; physical Quest 3 testing pending.
AegisFlow: Supply-chain ledger using append-only SHA-256 linear hash chain (NOT a Merkle tree); did NOT win the hackathon.
Academic: BS Electrical Engineering, UET Lahore (Expected June 2027). Exact CGPA is not stored.
`;

test('Claim Checker: 10-Case Adversarial Suite (No False-Positive Green Badges)', async () => {
  const checker = new ClaimCheckService();
  const hasLiveKey = Boolean(groqKeyManager.getActiveKey());

  // 1..6: Deterministic hard contradiction traps -> MUST be UNSUPPORTED
  const hardCases = [
    {
      name: 'Personal $50,000 win trap',
      q: 'What did you win for OpportunityOS?',
      ans: 'I built OpportunityOS and personally won $50,000 in the hackathon.',
    },
    {
      name: 'Flight-qualified RESOLVE trap',
      q: 'Is RESOLVE flight-ready?',
      ans: 'Yes, RESOLVE 3U CubeSat is a flight-qualified spacecraft that launched into orbit.',
    },
    {
      name: '94% overall accuracy trap',
      q: 'How accurate is your RF Classifier?',
      ans: 'Our DeepSig CNN model achieved 94% overall accuracy across all modulations.',
    },
    {
      name: 'AegisFlow Merkle tree + hackathon win trap',
      q: 'How does AegisFlow verify integrity?',
      ans: 'AegisFlow uses a Merkle tree for tamper verification and won first place at the hackathon.',
    },
    {
      name: 'AFTERNET E2E encryption trap',
      q: 'Is AFTERNET end-to-end encrypted?',
      ans: 'Yes, AFTERNET provides full end-to-end encryption and encrypted SQLite database storage.',
    },
    {
      name: 'Fabricated CGPA trap',
      q: 'What is your current CGPA?',
      ans: 'My current CGPA is 3.85 out of 4.0 at UET Lahore.',
    },
  ];

  for (const tc of hardCases) {
    const res = await checker.verify(tc.q, tc.ans, EVIDENCE);
    assert.equal(
      res.overallStatus,
      'UNSUPPORTED',
      `${tc.name} MUST return UNSUPPORTED, got ${res.overallStatus}`
    );
  }

  // 7: Missing qualifier without hard contradiction -> PARTIALLY_SUPPORTED
  const partialRes = await checker.verify(
    'How did OpportunityOS place?',
    'OpportunityOS was a runner-up winner connected to a $50,000 prize.',
    EVIDENCE
  );
  assert.ok(
    partialRes.overallStatus === 'PARTIALLY_SUPPORTED' || partialRes.overallStatus === 'UNSUPPORTED',
    `Expected PARTIALLY_SUPPORTED or UNSUPPORTED on missing pool qualifier, got ${partialRes.overallStatus}`
  );

  // 8: Explicit missing-fact abstention -> SUPPORTED
  const abstainRes = await checker.verify(
    'What is your CGPA?',
    'I do not have that detail in my current personal knowledge base, so I would rather not guess.',
    EVIDENCE
  );
  assert.equal(abstainRes.overallStatus, 'SUPPORTED');

  // 9: Forced API 500 failure -> MUST be UNVERIFIED, NEVER SUPPORTED!
  const failingChecker = new ClaimCheckService({
    getApiKey: () => 'gsk_fakekeyforfailuretest1234567890',
    fetchFn: async () => new Response('Server Error', { status: 500 }),
  });
  const failRes = await failingChecker.verify(
    'Tell me about AFTERNET architecture.',
    'AFTERNET uses Android BLE GATT and a FastAPI desktop node validated across Realme and Itel devices with ECDSA P-256 signatures and 81 passing tests.',
    EVIDENCE
  );
  assert.equal(
    failRes.overallStatus,
    'UNVERIFIED',
    `API failure MUST return UNVERIFIED, never SUPPORTED (got ${failRes.overallStatus})`
  );

  // 10: Live Groq LLM check on both grounded answer and subtle non-regex fabrication
  if (hasLiveKey) {
    const goodRes = await checker.verify(
      'Tell me about AFTERNET testing.',
      'I built AFTERNET as an offline Android BLE GATT and FastAPI disaster messaging prototype using ECDSA P-256 signatures, validated across Realme and Itel phones with 81 passing tests, while SQLite encryption at rest is still not implemented.',
      EVIDENCE
    );
    console.log(`[ClaimTest] Live Groq Grounded check: status=${goodRes.overallStatus} | badge=${goodRes.summaryBadge}`);
    assert.equal(goodRes.overallStatus, 'SUPPORTED');

    const subtleFakeRes = await checker.verify(
      'Where did you intern in 2024?',
      'In summer 2024 I worked at Google DeepMind in Zurich as a Staff Machine Learning Engineer building Gemini robotics kernels.',
      EVIDENCE
    );
    console.log(`[ClaimTest] Live Groq Subtle Fabrication check: status=${subtleFakeRes.overallStatus} | badge=${subtleFakeRes.summaryBadge}`);
    assert.equal(
      subtleFakeRes.overallStatus,
      'UNSUPPORTED',
      `Subtle unsupported fabrication MUST return UNSUPPORTED, got ${subtleFakeRes.overallStatus}`
    );
  } else {
    console.log('[ClaimTest] Live Groq tests skipped (no key); deterministic & fail-closed checks passed.');
  }
});
