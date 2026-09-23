/**
 * InterviewPilot — Intelligent Speech & Role Classifier
 *
 * Distinguishes between:
 * 1. Interviewer Questions (interrogatives, interview prompts, follow-ups)
 * 2. Candidate Answers (reading the AI Coach suggestion, 1st-person self-statements, conversational responses)
 * 3. Fillers & Noise (stuttering, acoustic hallucinations, isolated background sounds)
 *
 * Employs a multi-signal scoring system:
 * - Signal 1: Echo & Lexical N-Gram Overlap with Active AI Suggestion
 * - Signal 2: 1st-Person Declarative & Self-Referential Grammar
 * - Signal 3: Interrogative Inversion & Question Mark Detection
 * - Signal 4: Conversational Turn-Taking Context & Noise Guard
 */

export type SpokenRole = 'question' | 'answer' | 'filler';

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
  /\b(i usually|i prefer|i think that|from my perspective|for me|so basically i|so what i did|so in this case i|in my opinion|my approach is|my approach was|i think it's|i feel that)\b/i,
  // Conversational answering starters & acknowledgements
  /^(yes|yeah|sure|definitely|absolutely|right|of course|to answer that|well basically|as mentioned|thank you|thanks for asking|okay|ok|sounds good|got it|alright|cool|makes sense|i see|sure thing|no problem)\b/i,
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

// ── Patterns for Whisper Acoustic Noise & Repetitive Artifacts ──────────────
const NOISE_OR_FILLER_PATTERNS = [
  /^(cha(\s*cha)+)$/i,
  /^(tch(\s*tch)+)$/i,
  /^(ha(\s*ha)+)$/i,
  /^(\.{1,}|-{1,}|,{1,})$/,
  /^(so|uh|um|oh|ah|mhm|hmm|huh|there|okay|right|all right|mama|al-azhar|al azhar|talk to sisma|bad drinks|septic)$/i,
];

/** Strip conversational prefixes or salutations to accurately detect questions */
function stripLeadingSalutation(text: string): string {
  return text
    .replace(/^(hi|hello|hey|okay|ok|so|well|all right|tell me|now)\s*,?\s*([a-z0-9_-]+\s*,?\s*)?/i, '')
    .trim();
}

/**
 * Classifies an incoming transcribed speech segment as:
 * - 'question': Substantive interviewer question or prompt
 * - 'answer': Candidate speaking / echoing the coach response
 * - 'filler': Ambient acoustic noise, repetitive syllables, or minor filler sound
 */
export function classifyUtterance(
  text: string,
  context?: ClassificationContext
): ClassificationResult {
  const clean = text.trim();
  if (!clean) {
    return {
      role: 'filler',
      confidence: 1.0,
      reason: 'Empty utterance',
      echoRatio: 0,
      scores: { candidateScore: 0, interviewerScore: 0 },
    };
  }

  // 1. Check for pure noise or repetitive filler artifacts (ignoring trailing punctuation)
  const strippedNoise = clean.replace(/[\.\,\?\!\-\s]+$/g, '').trim();
  for (const pattern of NOISE_OR_FILLER_PATTERNS) {
    if (pattern.test(strippedNoise)) {
      return {
        role: 'filler',
        confidence: 0.95,
        reason: `Ignored filler/noise pattern: "${clean}"`,
        echoRatio: 0,
        scores: { candidateScore: 0, interviewerScore: 0 },
      };
    }
  }

  const rawWords = tokenize(clean);
  const utteranceTokens = extractContentTokens(clean);

  // Single word without a question mark is never a question
  if (rawWords.length <= 1 && !clean.endsWith('?')) {
    return {
      role: 'filler',
      confidence: 0.9,
      reason: `Isolated word without question mark: "${clean}"`,
      echoRatio: 0,
      scores: { candidateScore: 0, interviewerScore: 0 },
    };
  }

  let candidateScore = 0;
  let interviewerScore = 0;
  const reasons: string[] = [];

  // ── Signal 1: Echo Detection (comparing with Active AI Suggestion) ─────────
  let echoRatio = 0;
  let hasPhraseEcho = false;
  let matchedTokens = 0;

  if (context?.activeSuggestion && context.activeSuggestion.trim().length > 15) {
    const suggestionContentTokens = new Set(extractContentTokens(context.activeSuggestion));
    const suggestionLower = context.activeSuggestion.toLowerCase();

    // 1a. Token overlap
    if (utteranceTokens.length > 0) {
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
        const hasContent = rawWords[i].length > 2 || rawWords[i + 1].length > 2 || rawWords[i + 2].length > 2;
        if (hasContent && suggestionLower.includes(triGram)) {
          hasPhraseEcho = true;
          break;
        }
      }
    }

    // Meaningful echo requires at least 2 content tokens matching OR a 3-word phrase match
    if ((echoRatio >= 0.40 && matchedTokens >= 2) || hasPhraseEcho) {
      const boost = Math.min(80, Math.round(echoRatio * 100) + (hasPhraseEcho ? 35 : 0));
      candidateScore += boost;
      reasons.push(`Echoing AI suggestion (overlap: ${(echoRatio * 100).toFixed(0)}%${hasPhraseEcho ? ', phrase match' : ''})`);
    }
  }

  // ── Signal 2: Candidate 1st-Person Declarative Grammar ──────────────────────
  let matched1stPerson = false;
  for (const pattern of CANDIDATE_1ST_PERSON_PATTERNS) {
    if (pattern.test(clean)) {
      matched1stPerson = true;
      candidateScore += 50;
      reasons.push(`Candidate 1st-person phrasing ("${clean.slice(0, 30)}...")`);
      break;
    }
  }

  // ── Signal 3: Interviewer Question Intent ───────────────────────────────────
  // Test both original string and stripped-salutation string (e.g. "Hi Arthas, have you ever build a game?")
  const strippedClean = stripLeadingSalutation(clean);
  let matchedInterviewerPattern = false;
  for (const pattern of INTERVIEWER_QUESTION_PATTERNS) {
    if (pattern.test(clean) || pattern.test(strippedClean)) {
      matchedInterviewerPattern = true;
      interviewerScore += 55;
      reasons.push(`Interviewer prompt/interrogative start ("${clean.slice(0, 30)}...")`);
      break;
    }
  }

  // Question mark indicates question only if accompanied by sufficient word length
  if (clean.endsWith('?')) {
    if (rawWords.length >= 2) {
      interviewerScore += 40;
      reasons.push('Ends with question mark');
    }
  }

  // ── Signal 4: Active Suggestion Preservation Bias ───────────────────────────
  // When an AI suggestion is actively on screen:
  // If the utterance has NO interviewer cues, it's either the candidate talking or ambient conversation
  if (context?.hasActiveSuggestion && context.activeSuggestion && context.activeSuggestion.length > 20) {
    if (!matchedInterviewerPattern && !clean.endsWith('?')) {
      candidateScore += 30;
      reasons.push('Active AI suggestion waiting on screen');
    }
  }

  // ── Final Decision ─────────────────────────────────────────────────────────
  // A question MUST have explicit interviewer cues (interviewerScore >= 40)
  // AND must outweigh candidate cues
  const isQuestion = interviewerScore >= 40 && interviewerScore > candidateScore && rawWords.length >= 2;
  const isCandidate = candidateScore > 0 && candidateScore >= interviewerScore;

  let role: SpokenRole = 'filler';
  if (isQuestion) {
    role = 'question';
  } else if (isCandidate || candidateScore > 0) {
    role = 'answer';
  } else {
    // Neither interviewer nor candidate scored: check if substantive enough to be candidate conversation
    if (rawWords.length >= 4) {
      role = 'answer';
      reasons.push('Candidate conversational speech');
    } else {
      role = 'filler';
      reasons.push('Ambient audio snippet / filler');
    }
  }

  const margin = Math.abs(candidateScore - interviewerScore);
  const confidence = Math.min(1.0, Math.max(0.6, 0.5 + margin / 120));

  return {
    role,
    confidence: Number(confidence.toFixed(2)),
    reason: reasons.length > 0 ? reasons.join('; ') : (role === 'question' ? 'Interviewer question' : 'Candidate speech'),
    echoRatio: Number(echoRatio.toFixed(2)),
    scores: {
      candidateScore,
      interviewerScore,
    },
  };
}
