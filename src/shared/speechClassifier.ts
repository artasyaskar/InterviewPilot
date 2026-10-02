/**
 * InterviewPilot — Intelligent Speech, Turn & Mid-Answer Barge-In Classifier (v3.3)
 *
 * Handles Parakeet-grade conversational turn detection:
 * - Separates Interviewer Questions, Candidate Answers, Backchannel Nods, & Whisper Noise
 * - Detects and splits merged single-mic Barge-In Interruptions ("...candidate words. Wait, why SQLite?")
 * - Recognizes ultra-short interviewer follow-up probes ("Why SQLite?", "Complexity?", "Any trade-offs?")
 * - Computes live Glance Anchor coverage as the candidate speaks aloud
 */

export type SpokenRole = 'question' | 'answer' | 'filler';

export interface ClassificationContext {
  activeSuggestion?: string;
  activeQuestion?: string;
  hasActiveSuggestion?: boolean;
  phase?: string;
}

export interface ClassificationResult {
  role: SpokenRole;
  confidence: number;
  reason: string;
  echoRatio: number;
  isBargeIn: boolean;
  isBackchannel: boolean;
  isShortFollowUp: boolean;
  extractedQuestion?: string;
  candidatePrefix?: string;
  scores: {
    candidateScore: number;
    interviewerScore: number;
  };
}

const STOPWORDS = new Set([
  'a', 'about', 'above', 'after', 'again', 'against', 'all', 'am', 'an', 'and', 'any', 'are',
  "aren't", 'as', 'at', 'be', 'because', 'been', 'before', 'being', 'below', 'between', 'both',
  'but', 'by', 'can', "can't", 'cannot', 'could', "couldn't", 'did', "didn't", 'do', 'does',
  "doesn't", 'doing', "don't", 'down', 'during', 'each', 'few', 'for', 'from', 'further',
  'had', "hadn't", 'has', "hasn't", 'have', "haven't", 'having', 'he', "he'd", "he'll",
  "he's", 'her', 'here', "here's", 'hers', 'herself', 'him', 'himself', 'his', 'how', "how's",
  'i', "i'd", "i'll", "i'm", "i've", 'if', 'in', 'into', 'is', "isn't", 'it', "it's", 'its',
  'itself', "let's", 'me', 'more', 'most', "mustn't", 'my', 'myself', 'no', 'nor', 'not', 'of',
  'off', 'on', 'once', 'only', 'or', 'other', 'ought', 'our', 'ours', 'ourselves', 'out', 'over',
  'own', 'same', "shan't", 'she', "she'd", "she'll", "she's", 'should', "shouldn't", 'so',
  'some', 'such', 'than', 'that', "that's", 'the', 'their', 'theirs', 'them', 'themselves',
  'then', 'there', "there's", 'these', 'they', "they'd", "they'll", "they're", "they've",
  'this', 'those', 'through', 'to', 'too', 'under', 'until', 'up', 'very', 'was', "wasn't",
  'we', "we'd", "we'll", "we're", "we've", 'were', "weren't", 'what', "what's", 'when',
  "when's", 'where', "where's", 'which', 'while', 'who', "who's", 'whom', 'why', "why's",
  'with', "won't", 'would', "wouldn't", 'you', "you'd", "you'll", "you're", "you've",
  'your', 'yours', 'yourself', 'yourselves',
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0);
}

function extractContentTokens(text: string): string[] {
  return tokenize(text).filter((w) => (w.length >= 3 && !STOPWORDS.has(w)) || /\d/.test(w));
}

// ── 1st-Person Candidate Patterns ─────────────────────────────────────────────
const CANDIDATE_1ST_PERSON_PATTERNS = [
  /\b(my name is|i am|i'm|myself|i was born|i grew up|i graduated|i study|i am studying|i'm studying|i'm a|i am a)\b/i,
  /\b(i have|i've|i built|i worked|i work|i tuned|i validated|i tested|i wrote|i ran|my experience|in my experience|in my previous|in my last|my background|what i did|i used|i created|i led|i designed|i developed|i contributed|i started|i implemented|i handled|i managed|we used|we built)\b/i,
  /\b(i usually|i prefer|i think that|from my perspective|for me|so basically i|so what i did|so in this case i|in my opinion|my approach is|my approach was|i think it's|i feel that)\b/i,
  /^(yes|yeah|sure|definitely|absolutely|right|of course|to answer that|well basically|as mentioned|thank you|thanks for asking|okay|ok|sounds good|got it|alright|cool|makes sense|i see|sure thing|no problem)\b/i,
];

// ── Interviewer Question & Probing Follow-Up Patterns ─────────────────────────
const INTERVIEWER_QUESTION_PATTERNS = [
  /^(what|what's|whats|why|how|where|when|who|which|whose)\b/i,
  /^(can you|could you|would you|will you|do you|did you|have you|are you|is it|is there|should we|should you|may i)\b/i,
  /^(tell me|talk to me|walk me through|describe|explain|give me an example|elaborate on|compare|let's discuss|can we talk about)\b/i,
];

const SHORT_FOLLOWUP_PATTERNS = [
  /^(why|how come|what about|how about|and what about|what if|what happens|any trade[- ]?offs|trade[- ]?offs|time complexity|space complexity|and complexity|and latency|and the latency|why not|how would you scale|could you optimize|can you optimize|how so|any limitations|what limitations)\b/i,
];

const INTERROGATIVE_WORD_REGEX =
  /\b(what|why|how|where|when|who|which|whose|could|would|can|did|does|do|explain|describe|compare|limitations|tradeoffs|trade-offs)\b/i;

// ── Listening Backchannel Acknowledgements (Never Overwrite Answer) ───────────
const BACKCHANNEL_PHRASES = new Set([
  'hmm', 'mm hmm', 'mm-hmm', 'mhm', 'uh huh', 'uh-huh', 'yeah', 'yep', 'yes', 'okay', 'ok',
  'right', 'got it', 'makes sense', 'interesting', 'nice', 'cool', 'sure', 'go ahead',
  'keep going', 'fair enough', 'i see', 'alright', 'sounds good', 'great', 'awesome',
  'good point', 'very good', 'okay cool', 'okay great', 'yeah sure', 'oh okay', 'ah okay',
]);

// ── Known Whisper Silence Hallucinations & Acoustic Artifacts ─────────────────
const HALLUCINATION_PATTERNS = [
  /^(cha(\s*cha)+)$/i,
  /^(tch(\s*tch)+)$/i,
  /^(ha(\s*ha)+)$/i,
  /^[\.\,\?\!\-\s]+$/,
  /\b(thanks for watching|thank you for watching|subtitles by|subscribe to|amara\.org)\b/i,
  /\b(al-azhar|al azhar|talk to sisma|bad drinks|principal tendulia|septic)\b/i,
  /^(so|uh|um|oh|ah|huh|there|mama)$/i,
  /^(thank you(\s+very\s+much|\s+so\s+much)?|thanks(\s+a\s+lot)?|you|bye|goodbye|see you(\s+soon|\s+later)?|music|applause|laughter)[\.\!\?\s]*$/i,
  /\b(?:zero,\s*inter,\s*wasapi|resolve\s*3u\s*cenes)\b/i,
  /^(?:[A-Z0-9]{2,8},\s*){2,}[A-Z0-9]{2,8}\.?$/,
  /[\u0400-\u04FF\u3040-\u30FF\u4E00-\u9FFF]{2,}/,
];

const DEVANAGARI_RE = /[\u0900-\u097F]{2,}/;
const REPEATED_NOISE_CLAUSE_RE =
  /^([a-z][a-z'’,-]*(?:\s+[a-z][a-z'’,-]*){1,5})[.!?\s]+\1(?:[.!?\s]+\1)*[.!?\s]*$/i;
const TECH_OR_INTERROGATIVE_TERM_RE =
  /\b(what|why|how|where|when|who|which|whose|tell|explain|describe|walk|could|would|can|sql|sqlite|postgres|react|next|python|gemini|vertex|afternet|cubesat|orbit|raspberry|esp32|lora|api|ble|gatt|openscad)\b/i;
const SECOND_PERSON_ADDRESS_RE = /\b(you|your|yours|you've|you're|yourself)\b/i;

export interface HallucinationFilterOptions {
  languageMode?: 'en' | 'auto';
}

export function isInterviewerBackchannel(text: string): boolean {
  const clean = text.trim();
  if (!clean || clean.includes('?')) return false;
  if (INTERROGATIVE_WORD_REGEX.test(clean)) return false;
  const normalized = clean
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return false;
  const words = normalized.split(/\s+/);
  if (words.length > 4) return false;
  return BACKCHANNEL_PHRASES.has(normalized) || BACKCHANNEL_PHRASES.has(normalized.replace(/-/g, ' '));
}

export function isWhisperHallucination(
  text: string,
  options?: HallucinationFilterOptions
): boolean {
  const clean = text.trim();
  if (!clean) return true;
  const stripped = clean.replace(/[\.\,\?\!\-\s]+$/g, '').trim();
  if (!stripped) return true;
  for (const pat of HALLUCINATION_PATTERNS) {
    if (pat.test(clean) || pat.test(stripped)) return true;
  }
  if (
    !clean.includes('?') &&
    REPEATED_NOISE_CLAUSE_RE.test(clean) &&
    !TECH_OR_INTERROGATIVE_TERM_RE.test(clean)
  ) {
    return true;
  }
  const languageMode = options?.languageMode ?? 'en';
  if (languageMode === 'en') {
    if (DEVANAGARI_RE.test(clean)) return true;
    const alphaNum = stripped.replace(/[^a-zA-Z0-9]/g, '');
    return alphaNum.length === 0;
  }
  // In multilingual ('auto') mode, allow non-Latin scripts such as Devanagari/Urdu/European accents
  return !/[\p{L}\p{N}]/u.test(stripped);
}

function stripLeadingSalutation(text: string): string {
  return text
    .replace(
      /^(?:(?:hi|hello|hey|okay|ok|right|sure|interesting|so|well|all right|alright|tell me|now|wait|hold on|hang on|then|and)[\s,]+)+/i,
      ''
    )
    .trim();
}

function looksLikeQuestionClause(clause: string): boolean {
  const c = clause.trim();
  if (!c) return false;
  const words = tokenize(c);
  if (c.endsWith('?') && words.length >= 2) return true;
  const stripped = stripLeadingSalutation(c);
  for (const p of INTERVIEWER_QUESTION_PATTERNS) {
    if (p.test(c) || p.test(stripped)) return true;
  }
  for (const p of SHORT_FOLLOWUP_PATTERNS) {
    if (p.test(c) || p.test(stripped)) return words.length >= 2;
  }
  return false;
}

/**
 * Splits merged single-mic utterances where the candidate was answering and the
 * interviewer interrupted mid-turn without a VAD silence boundary.
 */
export function extractEmbeddedInterruption(text: string): {
  isBargeIn: boolean;
  candidatePrefix: string;
  extractedQuestion: string;
} {
  const clean = text.trim();
  if (!clean || tokenize(clean).length < 5) {
    return { isBargeIn: false, candidatePrefix: '', extractedQuestion: '' };
  }

  // Strategy A: Explicit interviewer interruption phrase(s) following non-empty candidate speech
  const cueUnit =
    '(?:wait(?:\\s+a\\s+sec(?:ond)?)?|hold on|hang on|sorry to interrupt|sorry to cut you off|let me interrupt|let me stop you|excuse me|one second|quick question|real quick|before you continue|can i ask(?: you)?|pause there)';
  const interruptCueRegex = new RegExp(
    `(?:^|[\\s,\\.\\;\\!]+)(?:${cueUnit}(?:[\\s,]+${cueUnit})*\\b[\\s,\\:\\-\\.]+)(.+)$`,
    'i'
  );
  const cueMatch = clean.match(interruptCueRegex);
  if (cueMatch && cueMatch.index !== undefined && cueMatch.index > 6) {
    const prefix = clean.slice(0, cueMatch.index).trim().replace(/[,\.;\s]+$/, '');
    const suffix = cueMatch[1].trim();
    if (tokenize(prefix).length >= 3 && tokenize(suffix).length >= 2 && looksLikeQuestionClause(suffix)) {
      return {
        isBargeIn: true,
        candidatePrefix: prefix,
        extractedQuestion: suffix,
      };
    }
  }

  // Strategy B: Explicit sentence split ("So I built X with BLE. Why SQLite?")
  const sentences = clean
    .split(/(?<=[\.\!])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (sentences.length >= 2) {
    for (let i = 1; i < sentences.length; i++) {
      const candidatePart = sentences.slice(0, i).join(' ').replace(/[\.\!]+$/, '').trim();
      const tailPart = sentences.slice(i).join(' ').trim();
      const prefixLooksCandidate = CANDIDATE_1ST_PERSON_PATTERNS.some((p) => p.test(candidatePart));
      if (prefixLooksCandidate && looksLikeQuestionClause(tailPart)) {
        return {
          isBargeIn: true,
          candidatePrefix: candidatePart,
          extractedQuestion: tailPart,
        };
      }
    }
  }

  // Strategy C: Same-sentence mid-clause interviewer question cut-in after 1st-person narrative
  const clauseRegex =
    /[\s,\;]+(?:but\s+)?((?:why did you|why didn't you|why not|how did you|how would you|how do you handle|what if|what happens if|what about|could you explain|can you explain|walk me through)\b.+)$/i;
  const clauseMatch = clean.match(clauseRegex);
  if (clauseMatch && clauseMatch.index !== undefined && clauseMatch.index > 10) {
    const prefix = clean.slice(0, clauseMatch.index).trim().replace(/[,\;\.\s]+$/, '');
    const suffix = clauseMatch[1].trim();
    const prefixIs1stPerson = CANDIDATE_1ST_PERSON_PATTERNS.some((p) => p.test(prefix));
    if (prefixIs1stPerson && tokenize(prefix).length >= 4 && tokenize(suffix).length >= 3) {
      return {
        isBargeIn: true,
        candidatePrefix: prefix,
        extractedQuestion: suffix,
      };
    }
  }

  return { isBargeIn: false, candidatePrefix: '', extractedQuestion: '' };
}

/**
 * Computes which 3-second Glance Anchors the candidate has already covered aloud.
 */
export function computeAnchorCoverage(spokenText: string, glanceAnchors: string[]): boolean[] {
  if (!Array.isArray(glanceAnchors) || glanceAnchors.length === 0) return [];
  const spokenNorm = spokenText.toLowerCase();
  const spokenTokens = new Set(tokenize(spokenNorm));

  return glanceAnchors.map((anchor) => {
    const anchorContent = extractContentTokens(anchor);
    if (anchorContent.length === 0) {
      const fallback = tokenize(anchor).filter((w) => w.length >= 2);
      if (fallback.length === 0) return false;
      return fallback.some((t) => spokenTokens.has(t));
    }
    let hits = 0;
    for (const tok of anchorContent) {
      if (spokenTokens.has(tok) || spokenNorm.includes(tok)) {
        hits++;
      }
    }
    const ratio = hits / anchorContent.length;
    return anchorContent.length === 1 ? hits >= 1 : hits >= 2 || ratio >= 0.45;
  });
}

/**
 * Classifies an incoming transcribed speech segment as:
 * - 'question': Substantive interviewer question, follow-up, or mid-answer barge-in
 * - 'answer': Candidate speaking / echoing the coach response
 * - 'filler': Listening backchannel, Whisper noise hallucination, or empty audio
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
      isBargeIn: false,
      isBackchannel: false,
      isShortFollowUp: false,
      scores: { candidateScore: 0, interviewerScore: 0 },
    };
  }

  if (isWhisperHallucination(clean)) {
    return {
      role: 'filler',
      confidence: 0.95,
      reason: `Ignored filler/noise pattern: "${clean}"`,
      echoRatio: 0,
      isBargeIn: false,
      isBackchannel: false,
      isShortFollowUp: false,
      scores: { candidateScore: 0, interviewerScore: 0 },
    };
  }

  if (isInterviewerBackchannel(clean)) {
    return {
      role: 'filler',
      confidence: 0.92,
      reason: `Listening backchannel ignored: "${clean}"`,
      echoRatio: 0,
      isBargeIn: false,
      isBackchannel: true,
      isShortFollowUp: false,
      scores: { candidateScore: 0, interviewerScore: 0 },
    };
  }

  // Check merged mid-answer barge-in interruption first
  const barge = extractEmbeddedInterruption(clean);
  if (barge.isBargeIn && barge.extractedQuestion) {
    return {
      role: 'question',
      confidence: 0.93,
      reason: `Mid-answer barge-in detected ("${barge.extractedQuestion.slice(0, 40)}")`,
      echoRatio: 0,
      isBargeIn: true,
      isBackchannel: false,
      isShortFollowUp: tokenize(barge.extractedQuestion).length <= 6,
      extractedQuestion: barge.extractedQuestion,
      candidatePrefix: barge.candidatePrefix,
      scores: { candidateScore: 30, interviewerScore: 95 },
    };
  }

  const rawWords = tokenize(clean);
  const utteranceTokens = extractContentTokens(clean);

  // Single word without question mark is never a question
  if (rawWords.length <= 1 && !clean.endsWith('?')) {
    return {
      role: 'filler',
      confidence: 0.9,
      reason: `Isolated word without question mark: "${clean}"`,
      echoRatio: 0,
      isBargeIn: false,
      isBackchannel: false,
      isShortFollowUp: false,
      scores: { candidateScore: 0, interviewerScore: 0 },
    };
  }

  // Short sharp probing follow-ups ("Why SQLite?", "What's the complexity?", "Any trade-offs?")
  const isShortProbe =
    rawWords.length >= 2 &&
    rawWords.length <= 6 &&
    (SHORT_FOLLOWUP_PATTERNS.some((p) => p.test(clean)) || clean.endsWith('?')) &&
    !CANDIDATE_1ST_PERSON_PATTERNS.some((p) => p.test(clean));

  if (isShortProbe) {
    const activeAns = context?.phase === 'CANDIDATE_ANSWERING' || context?.phase === 'AI_GENERATING';
    return {
      role: 'question',
      confidence: 0.88,
      reason: `Short interviewer probe: "${clean}"`,
      echoRatio: 0,
      isBargeIn: Boolean(activeAns),
      isBackchannel: false,
      isShortFollowUp: true,
      extractedQuestion: clean,
      scores: { candidateScore: 0, interviewerScore: 85 },
    };
  }

  let candidateScore = 0;
  let interviewerScore = 0;
  const reasons: string[] = [];

  // Pre-evaluate explicit 1st-person candidate phrasing vs interviewer imperative/interrogative prompt
  let matched1stPersonPattern = false;
  for (const pattern of CANDIDATE_1ST_PERSON_PATTERNS) {
    if (pattern.test(clean)) {
      matched1stPersonPattern = true;
      candidateScore += 55;
      reasons.push(`Candidate 1st-person phrasing ("${clean.slice(0, 30)}...")`);
      break;
    }
  }

  const strippedClean = stripLeadingSalutation(clean);
  let matchedInterviewerPattern = false;
  for (const pattern of INTERVIEWER_QUESTION_PATTERNS) {
    if (pattern.test(clean) || pattern.test(strippedClean)) {
      matchedInterviewerPattern = true;
      interviewerScore += 60;
      reasons.push(`Interviewer prompt/interrogative start ("${clean.slice(0, 30)}...")`);
      break;
    }
  }

  if (matchedInterviewerPattern && !matched1stPersonPattern && SECOND_PERSON_ADDRESS_RE.test(clean)) {
    interviewerScore += 40;
    reasons.push('Direct second-person interviewer prompt');
  }

  // ── Signal 1: Echo Detection (comparing with Active AI Suggestion) ─────────
  let echoRatio = 0;
  let hasPhraseEcho = false;
  let matchedTokens = 0;

  if (context?.activeSuggestion && context.activeSuggestion.trim().length > 15) {
    const suggestionContentTokens = new Set(extractContentTokens(context.activeSuggestion));
    const suggestionLower = context.activeSuggestion.toLowerCase();

    if (utteranceTokens.length > 0) {
      for (const tok of utteranceTokens) {
        if (suggestionContentTokens.has(tok)) matchedTokens++;
      }
      echoRatio = matchedTokens / utteranceTokens.length;
    }

    if (rawWords.length >= 3) {
      for (let i = 0; i <= rawWords.length - 3; i++) {
        const triGram = `${rawWords[i]} ${rawWords[i + 1]} ${rawWords[i + 2]}`;
        const hasContent =
          rawWords[i].length > 2 || rawWords[i + 1].length > 2 || rawWords[i + 2].length > 2;
        if (hasContent && suggestionLower.includes(triGram)) {
          hasPhraseEcho = true;
          break;
        }
      }
    }

    if ((echoRatio >= 0.35 && matchedTokens >= 2) || hasPhraseEcho) {
      const rawBoost = Math.min(85, Math.round(echoRatio * 100) + (hasPhraseEcho ? 35 : 0));
      // Follow-up questions naturally reuse technical terms from the previous answer; cap echo boost unless 1st-person
      const cappedBoost =
        matchedInterviewerPattern && !matched1stPersonPattern ? Math.min(25, rawBoost) : rawBoost;
      candidateScore += cappedBoost;
      reasons.push(
        `Echoing AI suggestion (overlap: ${(echoRatio * 100).toFixed(0)}%${hasPhraseEcho ? ', phrase match' : ''})`
      );
    }
  }

  if (clean.endsWith('?') && rawWords.length >= 2) {
    interviewerScore += 40;
    reasons.push('Ends with question mark');
  }

  // ── Signal 4: Active Suggestion Preservation Bias ───────────────────────────
  if (context?.hasActiveSuggestion && context.activeSuggestion && context.activeSuggestion.length > 20) {
    if (!matchedInterviewerPattern && !clean.endsWith('?')) {
      candidateScore += 30;
      reasons.push('Active AI suggestion waiting on screen');
    }
  }

  // ── Final Decision ──────────────────────────────────────────────────────────
  const isQuestion =
    interviewerScore >= 40 && interviewerScore > candidateScore && rawWords.length >= 2;
  const isCandidate = candidateScore > 0 && candidateScore >= interviewerScore;

  let role: SpokenRole = 'filler';
  if (isQuestion) {
    role = 'question';
  } else if (isCandidate || candidateScore > 0) {
    role = 'answer';
  } else if (rawWords.length >= 4) {
    role = 'answer';
    reasons.push('Candidate conversational speech');
  } else {
    role = 'filler';
    reasons.push('Ambient audio snippet / filler');
  }

  const activeAns = context?.phase === 'CANDIDATE_ANSWERING' || context?.phase === 'AI_GENERATING';
  const isBargeIn = role === 'question' && Boolean(activeAns);
  const margin = Math.abs(candidateScore - interviewerScore);
  const confidence = Math.min(1.0, Math.max(0.6, 0.5 + margin / 120));

  return {
    role,
    confidence: Number(confidence.toFixed(2)),
    reason:
      reasons.length > 0
        ? reasons.join('; ')
        : role === 'question'
        ? 'Interviewer question'
        : 'Candidate speech',
    echoRatio: Number(echoRatio.toFixed(2)),
    isBargeIn,
    isBackchannel: false,
    isShortFollowUp: role === 'question' && rawWords.length <= 6,
    extractedQuestion: role === 'question' ? clean : undefined,
    scores: {
      candidateScore,
      interviewerScore,
    },
  };
}
