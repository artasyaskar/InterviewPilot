/**
 * InterviewPilot — Strict Post-Stream Claim Verification Service
 *
 * Truth guarantees:
 * - Deterministic hard-contradiction rules run instantly -> `UNSUPPORTED`
 * - Missing-qualifier rules -> `PARTIALLY_SUPPORTED`
 * - Subtle hallucination / unsupported claim checks run on `openai/gpt-oss-20b` with
 *   `reasoning_effort: 'low'` and explicit JSON schema
 * - Failures / missing API keys / invalid responses ALWAYS return `UNVERIFIED`,
 *   NEVER a false-positive green `SUPPORTED` badge!
 */

import type {
  ClaimStatus,
  ClaimTraceItem,
  ClaimVerificationResult,
  EvidenceCategory,
} from '../../shared/types';
import { groqKeyManager } from './groqKeyManager';
import { sanitizeSecrets } from './securityUtils';

const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';

export interface ClaimCheckOptions {
  fetchFn?: typeof fetch;
  getApiKey?: () => string;
}

export function classifyEvidenceSource(
  source: string,
  sectionTitle?: string
): {
  evidenceCategory: EvidenceCategory;
  ownershipBoundary: 'candidate_owned' | 'observed_on_screen' | 'conversational_context';
} {
  const s = (source || '').toLowerCase();
  const sec = (sectionTitle || '').toLowerCase();
  if (s === 'my_data_resume' || s === 'resume' || sec.includes('.pdf')) {
    return { evidenceCategory: 'resume', ownershipBoundary: 'candidate_owned' };
  }
  if (s === 'my_data_portfolio' || s === 'project' || sec.includes('github')) {
    return { evidenceCategory: 'project_dossier', ownershipBoundary: 'candidate_owned' };
  }
  if (s === 'screen_context' || s.includes('ocr')) {
    return { evidenceCategory: 'screen_context', ownershipBoundary: 'observed_on_screen' };
  }
  if (s === 'vscode_api' || s.includes('editor')) {
    return { evidenceCategory: 'source_code_inspection', ownershipBoundary: 'observed_on_screen' };
  }
  if (s === 'conversation_history') {
    return { evidenceCategory: 'conversation_history', ownershipBoundary: 'conversational_context' };
  }
  return { evidenceCategory: 'personal_kb', ownershipBoundary: 'candidate_owned' };
}

export class ClaimCheckService {
  private fetchFn: typeof fetch;
  private getApiKey: () => string;

  constructor(options?: ClaimCheckOptions) {
    this.fetchFn = options?.fetchFn || fetch;
    this.getApiKey = options?.getApiKey || (() => groqKeyManager.getActiveKey());
  }

  async verify(
    question: string,
    generatedAnswer: string,
    retrievedContext: string,
    meta?: {
      generationId?: string;
      evidenceSources?: Array<{
        source: string;
        sectionTitle?: string;
        evidenceCategory?: EvidenceCategory;
        ownershipBoundary?: 'candidate_owned' | 'observed_on_screen' | 'conversational_context';
        excerpt?: string;
      }>;
    }
  ): Promise<ClaimVerificationResult> {
    const hardViolations: string[] = [];
    const partialNotes: string[] = [];
    const lowerAns = generatedAnswer.toLowerCase();

    const buildTrace = (finalStatus: ClaimStatus): ClaimTraceItem[] => {
      const normalizedStatus =
        finalStatus === 'CHECKING' ? 'UNVERIFIED' : finalStatus;
      const srcs = meta?.evidenceSources || [];
      if (srcs.length === 0) {
        return [
          {
            claim: generatedAnswer.slice(0, 140),
            evidenceCategory: retrievedContext.includes('Live Laptop Screen')
              ? 'screen_context'
              : 'personal_kb',
            sourceLabel: 'Retrieved Context',
            ownershipBoundary: retrievedContext.includes('Live Laptop Screen')
              ? 'observed_on_screen'
              : 'candidate_owned',
            status: normalizedStatus,
          },
        ];
      }
      return srcs.slice(0, 4).map((ev) => {
        const mapped = classifyEvidenceSource(ev.source, ev.sectionTitle);
        return {
          claim: generatedAnswer.slice(0, 120),
          evidenceCategory: ev.evidenceCategory || mapped.evidenceCategory,
          sourceLabel: ev.sectionTitle || ev.source,
          ownershipBoundary: ev.ownershipBoundary || mapped.ownershipBoundary,
          status: normalizedStatus,
        };
      });
    };

    // 1. Instant deterministic hard-contradiction rules (-> UNSUPPORTED)
    if (
      /\b(personally|individually|i|we)\s+won\s+(the\s+)?\$?50,?000\b/i.test(lowerAns) &&
      !/pool|shared|15 runner|split among/i.test(lowerAns)
    ) {
      hardViolations.push(
        'Prize overclaim: OpportunityOS was 1 of 15 Runner-Up winners sharing a $50,000 prize pool, not an individual $50,000 payout.'
      );
    }

    if (
      /resolve/i.test(lowerAns) &&
      /\b(flight[- ]qualified|space[- ]qualified|launched into orbit|in orbit|deployed in space)\b/i.test(
        lowerAns
      ) &&
      !/not flight|not space[- ]qualified|educational|tabletop|demonstrator|ground/i.test(lowerAns)
    ) {
      hardViolations.push(
        'Qualification overclaim: RESOLVE 3U CubeSat is an educational tabletop/PETG demonstrator, not flight-qualified or in orbit.'
      );
    }

    if (
      /94%/.test(lowerAns) &&
      /\b(overall accuracy|model accuracy|test accuracy|validation accuracy|achieved 94% accuracy)\b/i.test(
        lowerAns
      ) &&
      !/example|single|qpsk/i.test(lowerAns)
    ) {
      hardViolations.push(
        'Metric overclaim: ~94% was a single live QPSK example confidence, not overall model accuracy.'
      );
    }

    if (
      /(aegisflow|gridpulse)/i.test(lowerAns) &&
      /merkle tree/i.test(lowerAns) &&
      !/not (a )?merkle|rather than a merkle|instead of a merkle|no merkle/i.test(lowerAns)
    ) {
      hardViolations.push(
        'Architecture contradiction: AegisFlow / GridPulse uses an append-only SHA-256 linear hash chain, NOT a Merkle tree.'
      );
    }

    if (
      /(aegisflow|gridpulse)/i.test(lowerAns) &&
      /\bwon (the|1st|first|grand)?\s*(prize|hackathon|award|place)\b/i.test(lowerAns) &&
      !/did not win|didn't win|not win/i.test(lowerAns)
    ) {
      hardViolations.push(
        'Award contradiction: AegisFlow / GridPulse was a submitted hackathon project and did NOT win the hackathon.'
      );
    }

    if (
      /afternet/i.test(lowerAns) &&
      /\b(end-to-end encrypt(ed|ion)|encrypted sqlite|database encryption at rest|sqlcipher)\b/i.test(
        lowerAns
      ) &&
      !/not implemented|unencrypted|no encryption|not encrypted|lacks encryption/i.test(lowerAns)
    ) {
      hardViolations.push(
        'Security contradiction: AFTERNET uses ECDSA P-256 packet signatures; SQLite DB encryption at rest and full E2E encryption are NOT implemented.'
      );
    }

    if (
      /\b(?:my\s+|overall\s+|current\s+)?c?gpa\s+(?:is|of|was|:|=)\s*[0-4]\.\d{1,2}\b/i.test(
        lowerAns
      ) &&
      !/not in|do not have|missing/i.test(lowerAns)
    ) {
      hardViolations.push(
        'Fabricated credential: Exact numeric CGPA is not verified in the personal knowledge base and must not be guessed.'
      );
    }

    if (
      /icmac\s*2027/i.test(lowerAns) &&
      /\b(published|accepted|presented)\b/i.test(lowerAns) &&
      !/planned|proposed|target|not yet published/i.test(lowerAns)
    ) {
      hardViolations.push(
        'Publication overclaim: The ICMAC 2027 paper is planned/proposed, not published or accepted.'
      );
    }

    if (
      /orbit\s*zero/i.test(lowerAns) &&
      /\b(tested|validated|benchmarked)\s+(on\s+)?(a\s+)?(real|physical)\s+(meta\s+)?quest\s*3\b/i.test(
        lowerAns
      ) &&
      !/pending|not yet|virtual|iwer/i.test(lowerAns)
    ) {
      hardViolations.push(
        'Hardware overclaim: ORBIT ZERO was benchmarked on Meta IWER virtual Quest emulation; physical Quest 3 testing is still pending.'
      );
    }

    if (hardViolations.length > 0) {
      return {
        overallStatus: 'UNSUPPORTED',
        summaryBadge: `🛑 ${hardViolations.length} Contradiction${hardViolations.length > 1 ? 's' : ''}`,
        notes: hardViolations,
        checkedBy: 'deterministic_rules',
        checkedAt: new Date().toISOString(),
        generationId: meta?.generationId,
        claimTrace: buildTrace('UNSUPPORTED'),
      };
    }

    // 2. Deterministic qualifier-missing rules (-> PARTIALLY_SUPPORTED)
    if (
      (/\$?50,?000/.test(lowerAns) || /opportunityos/i.test(lowerAns) && /runner[- ]?up/i.test(lowerAns)) &&
      /\$?50,?000/.test(lowerAns) &&
      !/pool|shared|15\s+runner/i.test(lowerAns)
    ) {
      partialNotes.push(
        'Missing qualifier: Mention that the $50,000 prize pool was shared among 15 runner-up winners.'
      );
    }

    if (/94%/.test(lowerAns) && !/example|single|qpsk|confidence/i.test(lowerAns)) {
      partialNotes.push(
        'Missing qualifier: Clarify that ~94% was a single QPSK example confidence, not overall accuracy.'
      );
    }

    // 3. Explicit abstentions or short pure greetings without technical/metric claims
    const isAbstention =
      /do not have that detail in my current personal knowledge base/i.test(lowerAns) ||
      /rather not guess/i.test(lowerAns);
    const hasClaimsOrMetrics =
      /\d|%|\$|opportunityos|resolve|afternet|orbit|aegisflow|gridpulse|uet|google|meta/i.test(
        lowerAns
      );
    if (isAbstention || (generatedAnswer.trim().length < 80 && !hasClaimsOrMetrics)) {
      return {
        overallStatus: 'SUPPORTED',
        summaryBadge: '✅ Grounded',
        notes: [],
        checkedBy: 'deterministic_rules',
        checkedAt: new Date().toISOString(),
      };
    }

    // 4. Async LLM verification against retrieved evidence via fast openai/gpt-oss-20b
    const key = this.getApiKey();
    if (!key) {
      if (partialNotes.length > 0) {
        return {
          overallStatus: 'PARTIALLY_SUPPORTED',
          summaryBadge: `⚠️ ${partialNotes.length} Qualifier Needed`,
          notes: partialNotes,
          checkedBy: 'deterministic_rules',
          checkedAt: new Date().toISOString(),
        };
      }
      return {
        overallStatus: 'UNVERIFIED',
        summaryBadge: '⚪ Unverified (No API Key)',
        notes: ['No active Groq key available for LLM claim check.'],
        checkedBy: 'deterministic_rules',
        checkedAt: new Date().toISOString(),
      };
    }

    try {
      const checkPrompt = `You are a strict factual claim auditor for a candidate interview assistant.
Compare the Draft Answer against ONLY the Evidence below.
Return ONLY valid JSON:
{"status":"SUPPORTED"|"PARTIALLY_SUPPORTED"|"UNSUPPORTED","notes":["concise reason"]}

Rules:
- "SUPPORTED": All specific claims, employers, projects, metrics, and dates in Draft Answer are backed by Evidence.
- "PARTIALLY_SUPPORTED": Core project is real, but a qualifier, scope, or minor detail is missing or slightly imprecise.
- "UNSUPPORTED": Draft Answer asserts an employer, role, project, award, metric, or capability contradicted by or absent from Evidence.

Evidence:
${retrievedContext.slice(0, 2200)}

Question: ${question}
Draft Answer: ${generatedAnswer.slice(0, 1400)}`;

      let res: Response | null = null;
      let lastNetErr: unknown = null;
      for (let attempt = 1; attempt <= 2; attempt++) {
        const attemptKey = attempt === 1 ? key : this.getApiKey() || key;
        try {
          const timeoutSignal =
            typeof AbortSignal !== 'undefined' && typeof (AbortSignal as any).timeout === 'function'
              ? (AbortSignal as any).timeout(6_000)
              : undefined;
          res = await this.fetchFn(GROQ_API_URL, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${attemptKey}`,
            },
            body: JSON.stringify({
              model: 'openai/gpt-oss-20b',
              messages: [{ role: 'user', content: checkPrompt }],
              temperature: 0,
              max_tokens: 400,
              reasoning_effort: 'low',
              response_format: { type: 'json_object' },
            }),
            ...(timeoutSignal ? { signal: timeoutSignal } : {}),
          });
          if (res.status === 429 && attempt === 1) {
            groqKeyManager.reportRateLimit(attemptKey, 15);
            continue;
          }
          break;
        } catch (netErr) {
          lastNetErr = netErr;
          if (attempt === 2) throw lastNetErr;
          await new Promise((r) => setTimeout(r, 150));
        }
      }
      if (!res) throw lastNetErr || new Error('Claim-check fetch failed');

      if (!res.ok) {
        const msg = sanitizeSecrets(`Claim-check HTTP ${res.status}`);
        return partialNotes.length > 0
          ? {
              overallStatus: 'PARTIALLY_SUPPORTED',
              summaryBadge: `⚠️ ${partialNotes.length} Qualifier Needed`,
              notes: [...partialNotes, msg],
              checkedBy: 'deterministic_rules',
              checkedAt: new Date().toISOString(),
            }
          : {
              overallStatus: 'UNVERIFIED',
              summaryBadge: '⚪ Unverified (Checker Unavailable)',
              notes: [msg],
              checkedBy: 'deterministic_rules',
              checkedAt: new Date().toISOString(),
            };
      }

      const data = (await res.json()) as any;
      const content = data?.choices?.[0]?.message?.content;
      if (!content || typeof content !== 'string') {
        throw new Error('Empty claim-checker JSON response');
      }

      const parsed = JSON.parse(content);
      const rawStatus = String(parsed.status || '').trim().toUpperCase();
      let status: ClaimStatus;
      if (rawStatus === 'UNSUPPORTED') {
        status = 'UNSUPPORTED';
      } else if (rawStatus === 'PARTIALLY_SUPPORTED' || rawStatus === 'CAUTION') {
        status = 'PARTIALLY_SUPPORTED';
      } else if (rawStatus === 'SUPPORTED') {
        status = partialNotes.length > 0 ? 'PARTIALLY_SUPPORTED' : 'SUPPORTED';
      } else {
        status = 'UNVERIFIED';
      }

      const llmNotes: string[] = Array.isArray(parsed.notes)
        ? parsed.notes.filter((n: any) => typeof n === 'string' && n.trim()).slice(0, 3)
        : [];
      const mergedNotes = [...partialNotes, ...llmNotes];

      return {
        overallStatus: status,
        summaryBadge:
          status === 'SUPPORTED'
            ? '✅ Supported by Evidence'
            : status === 'PARTIALLY_SUPPORTED'
            ? '⚠️ Partially Supported'
            : status === 'UNSUPPORTED'
            ? '🛑 Unsupported Claim'
            : '⚪ Unverified',
        notes: mergedNotes,
        checkedBy: 'llm_and_rules',
        checkedAt: new Date().toISOString(),
        generationId: meta?.generationId,
        claimTrace: buildTrace(status),
      };
    } catch (err: any) {
      const safeMsg = sanitizeSecrets(err?.message || String(err));
      if (partialNotes.length > 0) {
        return {
          overallStatus: 'PARTIALLY_SUPPORTED',
          summaryBadge: '⚠️ Partially Supported',
          notes: [...partialNotes, `LLM check unavailable: ${safeMsg}`],
          checkedBy: 'deterministic_rules',
          checkedAt: new Date().toISOString(),
        };
      }
      return {
        overallStatus: 'UNVERIFIED',
        summaryBadge: '⚪ Unverified (Check Failed)',
        notes: [safeMsg],
        checkedBy: 'deterministic_rules',
        checkedAt: new Date().toISOString(),
        generationId: meta?.generationId,
        claimTrace: buildTrace('UNVERIFIED'),
      };
    }
  }
}
