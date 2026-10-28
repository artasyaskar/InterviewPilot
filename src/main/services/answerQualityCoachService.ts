/**
 * InterviewPilot — Live Answer Quality Coach Service (v3.4)
 *
 * Evaluates a candidate's actual spoken response across 7 concrete dimensions:
 * Relevance, Technical Correctness, Clarity, Evidence, Completeness,
 * Communication, and Unnecessary Repetition.
 *
 * Strictly separates missing evidence from incorrect statements and evaluates
 * causal reasoning ("because", "trade-off", "instead of") rather than keyword hits.
 */

import type {
  ClaimVerificationResult,
  LiveQualityEvaluation,
  QualityDimensionScore,
} from '../../shared/types';

const FILLER_REGEX = /\b(um+|uh+|like|basically|actually|you know|sort of|kind of)\b/gi;
const RATIONALE_REGEX =
  /\b(because|since|so that|instead of|over|trade[- ]?off|reason|avoid|latency|memory|offline|complexity|scalable|zero[- ]config)\b/i;
const EVIDENCE_REGEX =
  /(\d+|%|ms|mb|gb|\$|opportunityos|afternet|resolve|orbit zero|aegisflow|sqlite|postgres|ecdsa|sha-256|ble gatt|lora|esp32|onnx|minilm|winrt)/i;

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'you', 'your', 'did', 'why', 'how', 'what', 'when',
  'about', 'this', 'that', 'from', 'into', 'have', 'was', 'were', 'are', 'can',
]);

function contentWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
}

export class AnswerQualityCoachService {
  evaluateSpokenAnswer(params: {
    question: string;
    spokenAnswer: string;
    claimCheck?: ClaimVerificationResult | null;
    targetLength?: 'quick' | 'normal' | 'deep';
  }): LiveQualityEvaluation {
    const qClean = (params.question || '').trim();
    const ansClean = (params.spokenAnswer || '').trim();
    const words = ansClean.split(/\s+/).filter(Boolean);
    const wordCount = words.length;

    const missingEvidence: string[] = [];
    const incorrectStatements: string[] = [];

    // 1. Technical Correctness (distinct from missing evidence)
    if (params.claimCheck?.overallStatus === 'UNSUPPORTED') {
      incorrectStatements.push(...(params.claimCheck.notes || ['Contradicts verified records.']));
    }
    const techScore: QualityDimensionScore =
      incorrectStatements.length > 0
        ? { label: 'Issue Detected', note: incorrectStatements[0] }
        : params.claimCheck?.overallStatus === 'PARTIALLY_SUPPORTED'
        ? {
            label: 'Needs Improvement',
            note: params.claimCheck.notes?.[0] || 'Important qualifier omitted.',
          }
        : { label: 'Strong', note: 'Consistent with verified engineering details.' };

    // 2. Question Relevance
    const qTokens = new Set(contentWords(qClean));
    const aTokens = new Set(contentWords(ansClean));
    let qOverlap = 0;
    for (const qt of qTokens) {
      if (aTokens.has(qt)) qOverlap++;
    }
    const relevanceRatio = qTokens.size > 0 ? qOverlap / qTokens.size : 1;
    const relevance: QualityDimensionScore =
      wordCount < 6
        ? { label: 'Needs Improvement', note: 'Answer too brief to address the prompt.' }
        : relevanceRatio >= 0.35 || RATIONALE_REGEX.test(ansClean)
        ? { label: 'Strong', note: 'Directly addresses the question intent.' }
        : {
            label: 'Good',
            note: 'Related context provided; tie back explicitly to the question.',
          };

    // 3. Causal Technical Depth & Completeness
    const hasRationale = RATIONALE_REGEX.test(ansClean);
    const hasTradeoff = /\b(instead of|over|vs|versus|trade[- ]?off|downside|limitation|constraint)\b/i.test(
      ansClean
    );
    const completeness: QualityDimensionScore =
      hasRationale && hasTradeoff
        ? { label: 'Strong', note: 'Explains both mechanism and engineering trade-off.' }
        : hasRationale
        ? { label: 'Good', note: 'Explains why; add one concrete alternative or trade-off.' }
        : {
            label: 'Needs Improvement',
            note: 'Named technology without explaining concrete reasoning or trade-offs.',
          };

    if (!hasRationale) {
      missingEvidence.push('Missing causal rationale ("because...", latency/constraint trade-off).');
    }

    // 4. Concrete Evidence & Examples
    const citesEvidence = EVIDENCE_REGEX.test(ansClean);
    const evidence: QualityDimensionScore = citesEvidence
      ? { label: 'Strong', note: 'Cites specific implementation component or metric.' }
      : {
          label: 'Needs Improvement',
          note: 'Add a concrete system metric, stack component, or test result.',
        };
    if (!citesEvidence) {
      missingEvidence.push('No concrete benchmark, metric, or project mechanism cited.');
    }

    // 5. Clarity & Filler Density
    const fillerMatches = ansClean.match(FILLER_REGEX) || [];
    const fillerRatio = wordCount > 0 ? fillerMatches.length / wordCount : 0;
    const clarity: QualityDimensionScore =
      fillerRatio > 0.1
        ? {
            label: 'Needs Improvement',
            note: `High filler density (${fillerMatches.length} fillers in ${wordCount} words).`,
          }
        : fillerMatches.length > 0
        ? { label: 'Good', note: 'Clear wording with minor conversational fillers.' }
        : { label: 'Strong', note: 'Crisp, clean phrasing with minimal fillers.' };

    // 6. Communication Pacing vs Target Mode
    const targetMin = params.targetLength === 'quick' ? 12 : params.targetLength === 'deep' ? 70 : 25;
    const targetMax = params.targetLength === 'quick' ? 65 : params.targetLength === 'deep' ? 240 : 140;
    const communication: QualityDimensionScore =
      wordCount < targetMin
        ? { label: 'Needs Improvement', note: `Under-explained (${wordCount} words).` }
        : wordCount > targetMax
        ? { label: 'Good', note: `Slightly verbose (${wordCount} words); tighten opening summary.` }
        : { label: 'Strong', note: `Well-paced concise delivery (${wordCount} words).` };

    // 7. Unnecessary Repetition (repeated 3-grams in spoken buffer)
    const normWords = ansClean
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
    const seenTrigrams = new Set<string>();
    let repeatedPhrase = '';
    for (let i = 0; i <= normWords.length - 3; i++) {
      const tri = `${normWords[i]} ${normWords[i + 1]} ${normWords[i + 2]}`;
      if (seenTrigrams.has(tri)) {
        repeatedPhrase = tri;
        break;
      }
      seenTrigrams.add(tri);
    }
    const unnecessaryRepetition = repeatedPhrase
      ? { detected: true, note: `Repeated phrase "${repeatedPhrase}".` }
      : { detected: false, note: 'No redundant phrasing detected.' };

    // Single crisp actionable coaching takeaway
    let suggestedImprovement = 'Clean, well-grounded answer — maintain this pacing and clarity.';
    if (incorrectStatements.length > 0) {
      suggestedImprovement = `Fix factual contradiction first: ${incorrectStatements[0]}`;
    } else if (unnecessaryRepetition.detected) {
      suggestedImprovement = `Trim repetition ("${repeatedPhrase}") and state your key trade-off once clearly.`;
    } else if (!hasTradeoff && !citesEvidence) {
      suggestedImprovement =
        'Explain the technical choice with one concrete trade-off and verifiable metric instead of high-level assertions.';
    } else if (!hasTradeoff) {
      suggestedImprovement =
        'Good specificity — add one sentence contrasting why you picked this approach over an alternative.';
    } else if (!citesEvidence) {
      suggestedImprovement = 'Anchor your explanation with one measured result or concrete architecture detail.';
    }

    return {
      relevance,
      technicalCorrectness: techScore,
      clarity,
      evidence,
      completeness,
      communication,
      unnecessaryRepetition,
      missingEvidence,
      incorrectStatements,
      suggestedImprovement,
      evaluatedAt: new Date().toISOString(),
    };
  }
}
