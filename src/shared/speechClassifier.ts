/**
 * InterviewPilot — Intelligent Speech & Role Classifier
 *
 * Distinguishes between:
 * 1. Interviewer Questions (interrogatives, interview prompts, follow-ups)
 * 2. Candidate Answers (reading the AI Coach suggestion, 1st-person self-statements, conversational responses)
 *
 * Employs a multi-signal scoring system:
 * - Signal 1: Echo & Lexical N-Gram Overlap with Active AI Suggestion
 * - Signal 2: 1st-Person Declarative & Self-Referential Grammar
 * - Signal 3: Interrogative Inversion & Question Mark Detection
 * - Signal 4: Conversational Turn-Taking Context
 */

export type SpokenRole = 'question' | 'answer';

export interface ClassificationContext {
  activeSuggestion?: string;
  activeQuestion?: string;
  hasActiveSuggestion?: boolean;
}

export interface ClassificationResult {
  role: SpokenRole;
  confidence: number;
  reason: string;
  echoRatio: number;
  scores: {
    candidateScore: number;
    interviewerScore: number;
  };
}

// Common stopwords to exclude when checking content overlap
const STOPWORDS = new Set([
  'a', 'about', 'above', 'after', 'again', 'against', 'all', 'am', 'an', 'and', 'any', 'are',
  'aren\'t', 'as', 'at', 'be', 'because', 'been', 'before', 'being', 'below', 'between', 'both',
  'but', 'by', 'can', 'can\'t', 'cannot', 'could', 'couldn\'t', 'did', 'didn\'t', 'do', 'does',
  'doesn\'t', 'doing', 'don\'t', 'down', 'during', 'each', 'few', 'for', 'from', 'further',
  'had', 'hadn\'t', 'has', 'hasn\'t', 'have', 'haven\'t', 'having', 'he', 'he\'d', 'he\'ll',
  'he\'s', 'her', 'here', 'here\'s', 'hers', 'herself', 'him', 'himself', 'his', 'how', 'how\'s',
  'i', 'i\'d', 'i\'ll', 'i\'m', 'i\'ve', 'if', 'in', 'into', 'is', 'isn\'t', 'it', 'it\'s', 'its',
  'itself', 'let\'s', 'me', 'more', 'most', 'mustn\'t', 'my', 'myself', 'no', 'nor', 'not', 'of',
  'off', 'on', 'once', 'only', 'or', 'other', 'ought', 'our', 'ours', 'ourselves', 'out', 'over',
  'own', 'same', 'shan\'t', 'she', 'she\'d', 'she\'ll', 'she\'s', 'should', 'shouldn\'t', 'so',
  'some', 'such', 'than', 'that', 'that\'s', 'the', 'their', 'theirs', 'them', 'themselves',
  'then', 'there', 'there\'s', 'these', 'they', 'they\'d', 'they\'ll', 'they\'re', 'they\'ve',
  'this', 'those', 'through', 'to', 'too', 'under', 'until', 'up', 'very', 'was', 'wasn\'t',
  'we', 'we\'d', 'we\'ll', 'we\'re', 'we\'ve', 'were', 'weren\'t', 'what', 'what\'s', 'when',
  'when\'s', 'where', 'where\'s', 'which', 'while', 'who', 'who\'s', 'whom', 'why', 'why\'s',
  'with', 'won\'t', 'would', 'wouldn\'t', 'you', 'you\'d', 'you\'ll', 'you\'re', 'you\'ve',
  'your', 'yours', 'yourself', 'yourselves'
]);

/** Extract normalized alphanumeric tokens */
function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0);
}

/** Extract meaningful content tokens (ignoring stopwords & single characters) */
function extractContentTokens(text: string): string[] {
  return tokenize(text).filter((w) => w.length >= 3 && !STOPWORDS.has(w));
}

// ── Patterns for Candidate Answering ──────────────────────────────────────────
const CANDIDATE_1ST_PERSON_PATTERNS = [
  // Introductions & identity
  /\b(my name is|i am|i'm|myself|i was born|i grew up|i graduated|i study|i am studying|i'm studying|i'm a|i am a)\b/i,
  // Past actions, work, experience
  /\b(i have|i've|i built|i worked|i work|my experience|in my experience|in my previous|in my last|my background|what i did|i used|i created|i led|i designed|i developed|i contributed|i started|i implemented|i handled|i managed)\b/i,
  // Personal opinions & reasoning
  /\b(i usually|i prefer|i think that|from my perspective|for me|so basically i|so what i did|so in this case i|in my opinion|my approach is|my approach was)\b/i,
  // Conversational answering starters & acknowledgements
  /^(yes|yeah|sure|definitely|absolutely|right|of course|to answer that|well basically|as mentioned|thank you|thanks for asking|okay|ok|sounds good|got it|alright|cool|makes sense|i see|sure thing)\b/i,
];

// ── Patterns for Interviewer Questions / Prompts ─────────────────────────────
const INTERVIEWER_QUESTION_PATTERNS = [
  // Interrogatives at start
  /^(what|what's|whats|why|how|where|when|who|which|whose)\b/i,
  // Modal auxiliary questions
  /^(can you|could you|would you|will you|do you|did you|have you|are you|is it|is there|should we|should you|may you)\b/i,
  // Interview imperatives / prompts
  /^(tell me|talk to me|walk me through|describe|explain|give me an example|elaborate on|say|let's discuss|can we talk about)\b/i,
];

/**
 * Classifies an incoming transcribed speech segment as either:
 * - 'question': Interviewer asking or prompting
 * - 'answer': Candidate speaking / echoing the coach response
 */
export function classifyUtterance(
  text: string,
  context?: ClassificationContext
): ClassificationResult {
  const clean = text.trim();
  if (!clean) {
    return {
      role: 'question',
      confidence: 0.5,
      reason: 'Empty utterance',
      echoRatio: 0,
      scores: { candidateScore: 0, interviewerScore: 0 },
    };
  }

  let candidateScore = 0;
  let interviewerScore = 0;
  const reasons: string[] = [];

  const utteranceTokens = extractContentTokens(clean);
  const rawWords = tokenize(clean);

  // ── Signal 1: Echo Detection (comparing with Active AI Suggestion) ─────────
  let echoRatio = 0;
  let hasPhraseEcho = false;

  if (context?.activeSuggestion && context.activeSuggestion.trim().length > 15) {
    const suggestionContentTokens = new Set(extractContentTokens(context.activeSuggestion));
    const suggestionLower = context.activeSuggestion.toLowerCase();

    // 1a. Token overlap
    if (utteranceTokens.length > 0) {
      let matchedTokens = 0;
      for (const tok of utteranceTokens) {
        if (suggestionContentTokens.has(tok)) {
          matchedTokens++;
        }
      }
      echoRatio = matchedTokens / utteranceTokens.length;
    }

    // 1b. N-gram (3-word phrase) sequence matching
    if (rawWords.length >= 3) {
      for (let i = 0; i <= rawWords.length - 3; i++) {
        const triGram = `${rawWords[i]} ${rawWords[i + 1]} ${rawWords[i + 2]}`;
        // Skip purely stopword trigrams like "and i am"
        const hasContent = rawWords[i].length > 2 || rawWords[i + 1].length > 2 || rawWords[i + 2].length > 2;
        if (hasContent && suggestionLower.includes(triGram)) {
          hasPhraseEcho = true;
          break;
        }
      }
    }

    if (echoRatio >= 0.20 || hasPhraseEcho) {
      const boost = Math.min(80, Math.round(echoRatio * 100) + (hasPhraseEcho ? 30 : 0));
      candidateScore += boost;
      reasons.push(`Echoing AI suggestion (overlap: ${(echoRatio * 100).toFixed(0)}%${hasPhraseEcho ? ', phrase match' : ''})`);
    }
  }

  // ── Signal 2: Candidate 1st-Person Declarative Grammar ──────────────────────
  let matched1stPerson = false;
  for (const pattern of CANDIDATE_1ST_PERSON_PATTERNS) {
    if (pattern.test(clean)) {
      matched1stPerson = true;
      candidateScore += 45;
      reasons.push(`Candidate 1st-person phrasing ("${clean.slice(0, 30)}...")`);
      break;
    }
  }

  // ── Signal 3: Interviewer Question Intent ───────────────────────────────────
  let matchedInterviewerPattern = false;
  for (const pattern of INTERVIEWER_QUESTION_PATTERNS) {
    if (pattern.test(clean)) {
      matchedInterviewerPattern = true;
      interviewerScore += 50;
      reasons.push(`Interviewer prompt/interrogative start ("${clean.slice(0, 30)}...")`);
      break;
    }
  }

  // Question mark strongly points to interviewer unless candidate is reciting
  if (clean.endsWith('?')) {
    interviewerScore += 35;
    reasons.push('Ends with question mark');
  }

  // ── Signal 4: Conversational Turn-Taking Context ────────────────────────────
  // If an AI suggestion is actively waiting on screen and hasn't been superseded:
  if (context?.hasActiveSuggestion && context.activeSuggestion && context.activeSuggestion.length > 20) {
    // If not explicitly asking a question, default bias favors candidate reading answer
    if (!matchedInterviewerPattern && !clean.endsWith('?')) {
      candidateScore += 25;
      reasons.push('Active AI suggestion waiting on screen');
    }
  }

  // ── Final Decision ─────────────────────────────────────────────────────────
  const isCandidate = candidateScore > interviewerScore && candidateScore >= 35;
  const role: SpokenRole = isCandidate ? 'answer' : 'question';
  const margin = Math.abs(candidateScore - interviewerScore);
  const confidence = Math.min(1.0, Math.max(0.6, 0.5 + margin / 150));

  return {
    role,
    confidence: Number(confidence.toFixed(2)),
    reason: reasons.length > 0 ? reasons.join('; ') : (role === 'question' ? 'Default interviewer question' : 'Candidate speech'),
    echoRatio: Number(echoRatio.toFixed(2)),
    scores: {
      candidateScore,
      interviewerScore,
    },
  };
}
