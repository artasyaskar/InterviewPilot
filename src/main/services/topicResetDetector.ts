export type NonProjectResetReason =
  | 'identity'
  | 'career'
  | 'portfolio_overview'
  | 'skills_personality'
  | 'unknown_topic_opener'
  | 'none';

export const SHORT_IDENTITY_RE =
  /\b(what(?:'s| is) your name|who are you|where do you study|which university)\b/i;

export const IDENTITY_BIO_RE =
  /\b(what(?:'s| is) your name|who are you|tell me about yourself|introduce yourself|walk me through your background|your background|your education|where do you study|which university|what are you studying|tell me a bit about yourself)\b/i;

export const CAREER_GOALS_RE =
  /\b(future\s+(?:goals?|plans?)|career\s+(?:goals?|plans?|direction|path|aspirations?)|where do you see yourself|next\s+(?:3|5|five|few)\s+years|long[- ]?term\s+(?:goals?|plans?)|short[- ]?term\s+(?:goals?|plans?)|master'?s|graduate\s+school|study\s+abroad|phd|scholarship\s+plans?|why\s+(?:this\s+role|do\s+you\s+want\s+to\s+join))\b/i;

export const PORTFOLIO_OVERVIEW_RE =
  /\b(tell me about your projects|what projects have you (?:built|worked on|done)|walk me through your projects|overview of your projects|list your projects|your key projects|your top projects|your portfolio|what have you built)\b/i;

export const SKILLS_PERSONALITY_RE =
  /\b(what are your (?:(?:core|main|top|key|technical)\s+)*(?:skills|strengths|weaknesses)|your (?:core |technical )?(?:skills|tech stack|strengths|weaknesses)|your working style|how do you work|how do you learn|how do you approach learning|what kind of engineer are you|describe your personality|what motivates you|your values)\b/i;

const UNKNOWN_TOPIC_OPENER_RE =
  /\b(?:tell me about|explain|walk me through|describe)\s+(?:your|the)\s+([a-z0-9][a-z0-9_-]*(?:\s+[a-z0-9_-]+){0,3})/i;

const TRAILING_OPENER_FILLERS = new Set([
  'design',
  'structure',
  'architecture',
  'idea',
  'project',
  'system',
  'implementation',
  'approach',
  'work',
  'build',
  'model',
  'app',
  'platform',
  'tool',
  'pipeline',
  'prototype',
  'setup',
  'solution',
]);

const GENERIC_FOLLOWUP_SUBJECTS = new Set([
  'architecture',
  'frontend',
  'front-end',
  'backend',
  'back-end',
  'matching',
  'state',
  'state management',
  'database',
  'design',
  'approach',
  'solution',
  'testing',
  'deployment',
  'latency',
  'caching',
  'auth',
  'authentication',
  'security',
  'idea',
  'project',
  'system',
  'role',
  'contribution',
  'challenges',
  'trade-offs',
  'tradeoffs',
  'limitations',
  'next steps',
  'improvements',
  'data flow',
  'pipeline',
  'structure',
  'stack',
  'workflow',
  'storage',
  'api',
  'gateway',
  'ui',
  'ux',
  'code',
  'algorithm',
  'performance',
  'scaling',
  'telemetry',
  'sensors',
  'radio',
  'link',
  'mesh',
  'sync',
  'protocol',
  'encryption',
  'verification',
  'rendering',
  'audio',
  'voice',
  'screen',
  'memory',
  'rag',
  'prompt',
  'model',
  'hardware',
  'software',
  'firmware',
  'avionics',
  'payload',
  'ground',
  'station',
  'ground station',
  'chassis',
  'frame',
  'ble',
  'gatt',
  'sqlite',
  'room',
  'postgres',
  'firestore',
  'firebase',
  'gemini',
  'vertex',
  'nextjs',
  'react',
  'fastapi',
  'kotlin',
  'android',
  'threejs',
  'webxr',
  'iwer',
  'esp32',
  'lora',
  'uart',
  'openscad',
  'petg',
  'docker',
  'gitlab',
  'ci',
  'cd',
]);

/**
 * Single source of truth for detecting when a question breaks away from any active
 * project lock (identity, career goals, broad portfolio/skills/personality, or an
 * explicit new topic opener whose entity does not belong to `activeProject`).
 */
export function detectNonProjectReset(
  question: string,
  activeProject?: string
): {
  shouldResetProject: boolean;
  reason: NonProjectResetReason;
  extractedSubject?: string;
} {
  const clean = (question || '').trim();
  if (!clean) {
    return { shouldResetProject: false, reason: 'none' };
  }

  if (IDENTITY_BIO_RE.test(clean)) {
    return { shouldResetProject: true, reason: 'identity' };
  }
  if (CAREER_GOALS_RE.test(clean)) {
    return { shouldResetProject: true, reason: 'career' };
  }
  if (PORTFOLIO_OVERVIEW_RE.test(clean)) {
    return { shouldResetProject: true, reason: 'portfolio_overview' };
  }
  if (SKILLS_PERSONALITY_RE.test(clean)) {
    return { shouldResetProject: true, reason: 'skills_personality' };
  }

  const openerMatch = clean.match(UNKNOWN_TOPIC_OPENER_RE);
  if (openerMatch && openerMatch[1]) {
    const rawPhrase = openerMatch[1].replace(/[?.!,;:]+$/g, '').trim();
    const rawTokens = rawPhrase.toLowerCase().split(/\s+/).filter(Boolean);
    const strippedTokens = [...rawTokens];
    while (strippedTokens.length > 0 && TRAILING_OPENER_FILLERS.has(strippedTokens[strippedTokens.length - 1])) {
      strippedTokens.pop();
    }

    if (strippedTokens.length > 0) {
      const candidatePhrase = strippedTokens.join(' ');
      const activeLower = (activeProject || '').toLowerCase();
      const hasNovelSubject =
        !GENERIC_FOLLOWUP_SUBJECTS.has(candidatePhrase) &&
        strippedTokens.some(
          (tok) =>
            tok.length >= 3 &&
            !GENERIC_FOLLOWUP_SUBJECTS.has(tok) &&
            (!activeLower || !activeLower.includes(tok))
        );

      if (hasNovelSubject) {
        return {
          shouldResetProject: true,
          reason: 'unknown_topic_opener',
          extractedSubject: candidatePhrase,
        };
      }
    }
  }

  return { shouldResetProject: false, reason: 'none' };
}
