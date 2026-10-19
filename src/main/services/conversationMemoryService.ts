/**
 * InterviewPilot — Multi-Turn Conversation Memory Service (v3.6)
 *
 * Maintains structured session state across follow-up questions with:
 * - Strict word-boundary project entity locking (never hijacked by verbs like "resolve")
 * - Cross-domain isolation & clean reset when switching between unrelated projects
 * - Structured persistent `ConversationTurnRecord[]` with parent_turn_id linkage, raw + corrected
 *   transcripts, monotonic boundaries, and compact older-turn summaries for bounded token usage
 */

import type {
  ConversationMemorySnapshot,
  ConversationTurnRecord,
  SpeakerIdentity,
} from '../../shared/types';
import { monotonicNowMs } from '../../shared/monotonicClock';
import { deduplicateRollingBoundary } from './incrementalTranscriptService';
import { detectNonProjectReset } from './topicResetDetector';
import { normalizeTechnicalTranscript } from './transcriptionService';

interface ProjectMatchRule {
  project: string;
  topic: string;
  domain: 'software' | 'hardware' | 'xr';
  patterns: RegExp[];
}

const PROJECT_RULES: ProjectMatchRule[] = [
  {
    project: 'OpportunityOS',
    topic: 'OpportunityOS (AI Discovery & SOP Platform)',
    domain: 'software',
    patterns: [
      /\bopportunity\s*os\b/i,
      /\boppertunityos\b/i,
      /\bsop\s+generation\b/i,
      /\bbuild\s+with\s+gemini\b/i,
      /\bxprize\b/i,
      /\bvertex\s*ai\b/i,
    ],
  },
  {
    project: 'AegisFlow / GridPulse',
    topic: 'AegisFlow / GridPulse (DevSecOps & Decision Ledger)',
    domain: 'software',
    patterns: [
      /\baegis\s*flow\b/i,
      /\bgrid\s*pulse\b/i,
      /\bhash\s+chain\b/i,
      /\bgitlab\s+transcend\b/i,
      /\bchange\s+passport\b/i,
      /\brfc\s*8785\b/i,
    ],
  },
  {
    project: 'AFTERNET',
    topic: 'AFTERNET (Offline BLE GATT Mesh)',
    domain: 'software',
    patterns: [
      /\bafternet\b/i,
      /\bble\s+gatt\b/i,
      /\becdsa\s*p-?256\b/i,
      /\boffline\s+emergency\s+(?:relay|mesh)\b/i,
      /\bun-?ocha\b/i,
    ],
  },
  {
    project: 'ORBIT ZERO',
    topic: 'ORBIT ZERO (WebXR Orbital Operations Sim)',
    domain: 'xr',
    patterns: [
      /\borbit\s*zero\b/i,
      /\bmeta\s*iwer\b/i,
      /\bdraw\s+calls?\b/i,
      /\bquest\s*3\b/i,
      /\bwebxr\b/i,
      /\bs-?band\s+downlink\b/i,
    ],
  },
  {
    project: 'RESOLVE 3U CubeSat',
    topic: 'RESOLVE 3U CubeSat (UET Lahore Research)',
    domain: 'hardware',
    patterns: [
      /\bresolve\s+(?:3u|cubesat|innovation|uet|comint|lab)\b/i,
      /\b3u\s*cubesat\b/i,
      /\bcubesat\b/i,
      /\b(?:quesat|q-?sat|cue\s*sat|cubsat|kubesat)\b/i,
      /\bopenscad\b/i,
      /\blora\s*sx1276\b/i,
      /\bicmac\b/i,
      /\bsuparco\b/i,
      /\bbladerf\b/i,
      /\bmlx90640\b/i,
      /\bnanosat(?:elite|_tdoa)?\b/i,
    ],
  },
  {
    project: 'InterviewPilot',
    topic: 'InterviewPilot (Local Audio & Screen System)',
    domain: 'software',
    patterns: [/\binterview\s*pilot\b/i, /\bwasapi\b/i, /\bwinrt\s+ocr\b/i, /\badb\s+reverse\b/i],
  },
  {
    project: 'AI Automatic Modulation Classifier',
    topic: 'RF Automatic Modulation Classifier (RadioML)',
    domain: 'hardware',
    patterns: [/\bmodulation\s+classif/i, /\bradioml\b/i, /\bqpsk\b/i, /\bamc\b/i],
  },
  {
    project: 'Autonomous Self-Balancing Robot',
    topic: 'Autonomous Self-Balancing Robot (PID / Lead-Lag)',
    domain: 'hardware',
    patterns: [/\bself[- ]balancing\b/i, /\binverted\s+pendulum\b/i, /\bmpu6050\b/i, /\blead[- ]lag\b/i],
  },
  {
    project: 'Project.Bible-Ai',
    topic: 'Project.Bible-Ai (RAG Document Intelligence)',
    domain: 'software',
    patterns: [/\bbible[- ]?ai\b/i, /\bproject\.bible\b/i],
  },
];

const TECH_TERMS = [
  'SQLite',
  'PostgreSQL',
  'Gemini',
  'Vertex AI',
  'FastAPI',
  'BLE GATT',
  'ECDSA P-256',
  'SHA-256',
  'LoRa SX1276',
  'ESP32',
  'Raspberry Pi 5',
  'Meta IWER',
  'ONNX',
  'MiniLM',
  'BM25',
  'Electron',
  'React',
  'Next.js',
  'TypeScript',
  'Tailwind',
  'Firestore',
  'Firebase',
  'Firebase Auth',
  'ID token',
  'verifyIdToken',
  'Cloud Functions',
  'Kubernetes',
  'CUDA',
  'Python',
  'Redis',
  'Three.js',
  'WebXR',
  'Docker',
];

const EXPLICIT_SOFTWARE_SHIFT_RE =
  /\b(frontend|front-end|react|next\.?js|tailwind|css|ui\/ux|backend\s+api|fastapi|postgres|redis|saas|graphql|firebase|firestore|vertex\s*ai|id\s+tokens?)\b/i;
const EXPLICIT_HARDWARE_SHIFT_RE =
  /\b(cubesat|satellite|esp32|lora|sdr|rf\s+signal|tdoa|antenna|aerospace|robot|pid|mpu6050|embedded)\b/i;
const SELF_INTRO_RE = /\b(tell me about yourself|introduce yourself|walk me through your background)\b/i;

const PROBE_OR_ANAPHORIC_RE =
  /\b(it|that|this|your|matching|limitations?|trade[- ]?offs?|scale|scaling|why\s+\w+|how\s+(?:did|do|does|would|could)|what\s+(?:did|does|do|happens|would|if)|where\s+(?:do|did|would)|latency|state|database|gemini|sqlite|postgres|challenges?|bottleneck|improve|next|auth(?:entication)?|id\s*tokens?|tokens?|verify|verification|verifies|fail|fails|failure|timeout|times?\s+out|retr(?:y|ies)|rate[- ]?limits?|consistency|firestore|firebase|vertex|backend|frontend|cach(?:e|ing)|error|fallback|policy|catch[- ]?up|throttl\w*|schedul\w*|recover\w*|heartbeat|watchdog|i2c|uart|crc|isr|timer|buffer|mutex|atomic|fps|timestep|replay|determinis\w*)\b/i;

export class ConversationMemoryService {
  private activeTopic = '';
  private activeProject = '';
  private activeProjectDomain: 'software' | 'hardware' | 'xr' | '' = '';
  private previousQuestions: ConversationMemorySnapshot['previousQuestions'] = [];
  private turns: ConversationTurnRecord[] = [];
  private activeCandidateTurnId: string | null = null;
  private currentRound = '';
  private interviewerFeedback: string[] = [];
  private compactHistorySummary = '';
  private turnSeqCounter = 0;
  private candidateAnswers: string[] = [];
  private technicalDecisions: string[] = [];
  private explainedConcepts: string[] = [];
  private unresolvedFollowUps: string[] = [];
  private activeScreenSequence = 0;
  private currentGenerationId = '';

  resolveQuestion(question: string): {
    activeProject: string;
    activeTopic: string;
    isContinuation: boolean;
    searchQuery: string;
    doNotRepeatIntro: boolean;
    parentTurnId?: string;
  } {
    const clean = normalizeTechnicalTranscript(question || '').correctedTranscript;
    const lastInterviewerTurn = this.getLastInterviewerTurn();

    let detectedRule: ProjectMatchRule | undefined;
    for (const rule of PROJECT_RULES) {
      if (rule.patterns.some((re) => re.test(clean))) {
        detectedRule = rule;
        break;
      }
    }

    if (detectedRule) {
      const switched = Boolean(this.activeProject && this.activeProject !== detectedRule.project);
      const sameProjectFollowUp = this.activeProject === detectedRule.project;
      if (switched) {
        // Purge previous topic's stack & explained bullets so Turn 6+ never drags Turn 1 hardware/software residue
        this.technicalDecisions = [];
        this.explainedConcepts = [];
        this.unresolvedFollowUps = [];
      }
      this.activeProject = detectedRule.project;
      this.activeTopic = detectedRule.topic;
      this.activeProjectDomain = detectedRule.domain;
      return {
        activeProject: this.activeProject,
        activeTopic: this.activeTopic,
        isContinuation: sameProjectFollowUp && !switched,
        searchQuery: clean,
        doNotRepeatIntro: Boolean(sameProjectFollowUp),
        parentTurnId: sameProjectFollowUp && !switched ? lastInterviewerTurn?.turn_id : undefined,
      };
    }

    const resetCheck = detectNonProjectReset(clean, this.activeProject);

    // Clear active project on domain shifts, identity/career/portfolio/skills resets, or unfamiliar topic openers
    if (
      resetCheck.shouldResetProject ||
      (this.activeProjectDomain === 'hardware' &&
        EXPLICIT_SOFTWARE_SHIFT_RE.test(clean) &&
        !EXPLICIT_HARDWARE_SHIFT_RE.test(clean)) ||
      (this.activeProjectDomain === 'software' && EXPLICIT_HARDWARE_SHIFT_RE.test(clean)) ||
      SELF_INTRO_RE.test(clean)
    ) {
      this.activeProject = '';
      this.activeTopic = '';
      this.activeProjectDomain = '';
      this.technicalDecisions = [];
      this.explainedConcepts = [];
      this.unresolvedFollowUps = [];
      return {
        activeProject: '',
        activeTopic: '',
        isContinuation: false,
        searchQuery: clean,
        doNotRepeatIntro: false,
      };
    }

    const words = clean.split(/\s+/).filter(Boolean);
    const probeOrAnaphoric = words.length <= 24 || PROBE_OR_ANAPHORIC_RE.test(clean);

    if (this.activeProject && probeOrAnaphoric && !SELF_INTRO_RE.test(clean)) {
      return {
        activeProject: this.activeProject,
        activeTopic: this.activeTopic,
        isContinuation: true,
        searchQuery: `${clean} (Active Project: ${this.activeProject})`,
        doNotRepeatIntro: true,
        parentTurnId: lastInterviewerTurn?.turn_id,
      };
    }

    // Even when no named project is active (general technical follow-up, e.g., auth -> token failure),
    // link consecutive related technical follow-ups to the previous interviewer turn!
    const isThreadFollowUp =
      Boolean(lastInterviewerTurn) &&
      !SELF_INTRO_RE.test(clean) &&
      (words.length <= 12 || PROBE_OR_ANAPHORIC_RE.test(clean));

    return {
      activeProject: this.activeProject,
      activeTopic: this.activeTopic,
      isContinuation: isThreadFollowUp,
      searchQuery: isThreadFollowUp && lastInterviewerTurn
        ? `${clean} (Following: ${lastInterviewerTurn.corrected_transcript.slice(0, 120)})`
        : clean,
      doNotRepeatIntro: isThreadFollowUp,
      parentTurnId: isThreadFollowUp ? lastInterviewerTurn?.turn_id : undefined,
    };
  }

  getLastInterviewerTurn(): ConversationTurnRecord | undefined {
    for (let i = this.turns.length - 1; i >= 0; i--) {
      const t = this.turns[i];
      if (t.speaker === 'INTERVIEWER' && t.turn_status === 'finalized') {
        return t;
      }
    }
    return undefined;
  }

  getTurns(): ConversationTurnRecord[] {
    return [...this.turns];
  }

  private appendTurnRecord(record: ConversationTurnRecord): void {
    this.turns.push(record);
    // Keep last 40 turns live; fold older turns cleanly into compactHistorySummary
    while (this.turns.length > 40) {
      const evicted = this.turns.shift()!;
      const label = evicted.speaker === 'INTERVIEWER' ? 'Q' : 'A';
      const snippet = `${label}: ${evicted.corrected_transcript.slice(0, 80)}`;
      this.compactHistorySummary = this.compactHistorySummary
        ? `${this.compactHistorySummary} | ${snippet}`.slice(-450)
        : snippet;
    }
  }

  recordTurn(params: {
    generationId: string;
    question: string;
    rawQuestion?: string;
    aiAnswer: string;
    followUps?: string[];
    speaker?: SpeakerIdentity;
    channel?: 'microphone' | 'interviewer_loopback' | 'typed';
    timestampStart?: string;
    timestampEnd?: string;
    monoStartMs?: number;
    monoEndMs?: number;
    interruptionStatus?: 'none' | 'barge_in' | 'interrupted_candidate';
    confidence?: number;
    screenSeq?: number;
  }): ConversationTurnRecord {
    const resolved = this.resolveQuestion(params.question);
    this.currentGenerationId = params.generationId;
    const nowIso = new Date().toISOString();
    const monoEnd = params.monoEndMs ?? monotonicNowMs();
    const monoStart = params.monoStartMs ?? monoEnd;

    if (resolved.activeTopic) {
      this.currentRound = resolved.activeTopic;
    } else if (/\bround\s*(?:\d+|one|two|three)\b/i.test(params.question)) {
      const m = params.question.match(/\bround\s*(?:\d+|one|two|three)[^.?!]{0,40}/i);
      if (m) this.currentRound = m[0].trim();
    }

    const fbMatch = params.question.match(
      /([^.?!]*\b(?:good point|great answer|strong point|solid|that makes sense|weakness|missed|gap|out of 10|next round|let's move on|moving to)\b[^.?!]*[.?!]?)/i
    );
    if (fbMatch && fbMatch[1].trim().length >= 8) {
      const snippet = fbMatch[1].trim().slice(0, 140);
      if (!this.interviewerFeedback.includes(snippet)) {
        this.interviewerFeedback.push(snippet);
        if (this.interviewerFeedback.length > 5) {
          this.interviewerFeedback = this.interviewerFeedback.slice(-5);
        }
      }
    }

    this.previousQuestions.push({
      generationId: params.generationId,
      question: params.question,
      project: resolved.activeProject || undefined,
      timestamp: nowIso,
    });
    if (this.previousQuestions.length > 20) {
      this.previousQuestions = this.previousQuestions.slice(-20);
    }

    const turnRecord: ConversationTurnRecord = {
      turn_id: `turn_${++this.turnSeqCounter}_${params.generationId}`,
      speaker: params.speaker || 'INTERVIEWER',
      channel: params.channel || 'interviewer_loopback',
      timestamp_start: params.timestampStart || nowIso,
      timestamp_end: params.timestampEnd || nowIso,
      monotonic_start_ms: monoStart,
      monotonic_end_ms: monoEnd,
      raw_transcript: (params.rawQuestion || params.question).trim(),
      corrected_transcript: params.question.trim(),
      turn_status: 'finalized',
      parent_turn_id: resolved.parentTurnId,
      related_topic: resolved.activeTopic || resolved.activeProject || undefined,
      interruption_status: params.interruptionStatus || 'none',
      confidence: params.confidence ?? 0.9,
      associated_screen_seq: params.screenSeq ?? (this.activeScreenSequence || undefined),
    };
    this.appendTurnRecord(turnRecord);

    // Track concrete stack mentioned for the active turn without pulling in stray unrelated words
    const combined = `${params.question} ${params.aiAnswer}`;
    for (const term of TECH_TERMS) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const termRe = new RegExp(`\\b${escaped}\\b`, 'i');
      if (termRe.test(combined) && !this.technicalDecisions.includes(term)) {
        this.technicalDecisions.push(term);
      }
    }
    if (this.technicalDecisions.length > 10) {
      this.technicalDecisions = this.technicalDecisions.slice(-10);
    }

    const firstSentence = params.aiAnswer.split(/[.!?]\s+/)[0]?.trim();
    if (firstSentence && firstSentence.length > 15 && !this.explainedConcepts.includes(firstSentence)) {
      this.explainedConcepts.push(firstSentence.slice(0, 140));
      if (this.explainedConcepts.length > 6) {
        this.explainedConcepts = this.explainedConcepts.slice(-6);
      }
    }

    if (Array.isArray(params.followUps) && params.followUps.length > 0) {
      this.unresolvedFollowUps = params.followUps.slice(0, 3);
    }

    return turnRecord;
  }

  upsertCandidateResponseSegment(
    spokenText: string,
    meta?: {
      rawText?: string;
      seq?: number;
      channel?: 'microphone' | 'interviewer_loopback';
      timestampStart?: string;
      timestampEnd?: string;
      monoStartMs?: number;
      monoEndMs?: number;
      confidence?: number;
      interrupted?: boolean;
      finalizeImmediately?: boolean;
    }
  ): ConversationTurnRecord | null {
    const clean = (spokenText || '').trim();
    if (!clean) return null;
    const rawClean = (meta?.rawText || clean).trim();
    const parentQ = this.getLastInterviewerTurn();
    const nowIso = new Date().toISOString();
    const monoEnd = meta?.monoEndMs ?? monotonicNowMs();
    const monoStart = meta?.monoStartMs ?? monoEnd;
    const segEntry = {
      seq: meta?.seq,
      monotonic_start_ms: monoStart,
      monotonic_end_ms: monoEnd,
      text: clean,
    };

    const activeIdx = this.activeCandidateTurnId
      ? this.turns.findIndex(
          (t) =>
            t.turn_id === this.activeCandidateTurnId &&
            t.speaker === 'CANDIDATE' &&
            t.turn_status === 'accumulating' &&
            (!parentQ || !t.parent_turn_id || t.parent_turn_id === parentQ.turn_id)
        )
      : -1;

    let record: ConversationTurnRecord;
    if (activeIdx >= 0) {
      const existing = this.turns[activeIdx];
      const mergedClean = deduplicateRollingBoundary(existing.corrected_transcript, clean).merged;
      const mergedRaw = deduplicateRollingBoundary(existing.raw_transcript, rawClean).merged;
      existing.corrected_transcript = mergedClean;
      existing.raw_transcript = mergedRaw;
      existing.timestamp_end = meta?.timestampEnd || nowIso;
      existing.monotonic_end_ms = Math.max(existing.monotonic_end_ms, monoEnd);
      existing.confidence = Number(
        (((existing.confidence || 0.9) + (meta?.confidence ?? 0.9)) / 2).toFixed(2)
      );
      existing.source_segments = [...(existing.source_segments || []), segEntry].slice(-40);
      if (meta?.interrupted) {
        existing.turn_status = 'interrupted';
        existing.interruption_status = 'interrupted_candidate';
      } else if (meta?.finalizeImmediately) {
        existing.turn_status = 'finalized';
      }
      record = existing;
      if (this.candidateAnswers.length > 0) {
        this.candidateAnswers[this.candidateAnswers.length - 1] = mergedClean;
      } else {
        this.candidateAnswers.push(mergedClean);
      }
    } else {
      const status: ConversationTurnRecord['turn_status'] = meta?.interrupted
        ? 'interrupted'
        : meta?.finalizeImmediately
        ? 'finalized'
        : 'accumulating';
      record = {
        turn_id: `turn_${++this.turnSeqCounter}_cand`,
        speaker: 'CANDIDATE',
        channel: meta?.channel || 'microphone',
        timestamp_start: meta?.timestampStart || nowIso,
        timestamp_end: meta?.timestampEnd || nowIso,
        monotonic_start_ms: monoStart,
        monotonic_end_ms: monoEnd,
        raw_transcript: rawClean,
        corrected_transcript: clean,
        turn_status: status,
        parent_turn_id: parentQ?.turn_id,
        related_topic: this.activeTopic || this.activeProject || undefined,
        interruption_status: meta?.interrupted ? 'interrupted_candidate' : 'none',
        confidence: meta?.confidence ?? 0.9,
        associated_screen_seq: this.activeScreenSequence || undefined,
        source_segments: [segEntry],
      };
      this.appendTurnRecord(record);
      this.activeCandidateTurnId = status === 'accumulating' ? record.turn_id : null;
      this.candidateAnswers.push(clean);
      if (this.candidateAnswers.length > 15) {
        this.candidateAnswers = this.candidateAnswers.slice(-15);
      }
    }

    if (meta?.interrupted || meta?.finalizeImmediately) {
      this.activeCandidateTurnId = null;
    }

    for (const term of TECH_TERMS) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const termRe = new RegExp(`\\b${escaped}\\b`, 'i');
      if (termRe.test(clean) && !this.technicalDecisions.includes(term)) {
        this.technicalDecisions.push(term);
      }
    }
    return record;
  }

  finalizeActiveCandidateResponse(
    status: 'finalized' | 'interrupted' = 'finalized'
  ): ConversationTurnRecord | null {
    if (!this.activeCandidateTurnId) return null;
    const target = this.turns.find((t) => t.turn_id === this.activeCandidateTurnId);
    this.activeCandidateTurnId = null;
    if (!target) return null;
    target.turn_status = status;
    if (status === 'interrupted') {
      target.interruption_status = 'interrupted_candidate';
    }
    if (this.candidateAnswers.length > 0) {
      this.candidateAnswers[this.candidateAnswers.length - 1] = target.corrected_transcript;
    }
    return target;
  }

  /**
   * Removes recently captured candidate segments that turn out to match a slower Channel A
   * interviewer loopback transcript arriving 1-4s later.
   */
  purgeRetroactiveCandidateEcho(
    matcher: (segText: string) => boolean,
    withinMonoMs = 9000,
    refMonoNowMs?: number
  ): { purgedCount: number; remainingText: string } {
    const nowMono = refMonoNowMs ?? monotonicNowMs();
    let purgedCount = 0;

    // Inspect active accumulating candidate turn OR most recent candidate turn inside window
    for (let i = this.turns.length - 1; i >= 0; i--) {
      const turn = this.turns[i];
      if (turn.speaker !== 'CANDIDATE') continue;
      const ageMs = nowMono - turn.monotonic_end_ms;
      if (turn.turn_id !== this.activeCandidateTurnId && ageMs > withinMonoMs) {
        break;
      }

      const segs = turn.source_segments || [];
      if (segs.length === 0) {
        if (ageMs <= withinMonoMs && matcher(turn.corrected_transcript)) {
          this.turns.splice(i, 1);
          if (this.activeCandidateTurnId === turn.turn_id) {
            this.activeCandidateTurnId = null;
          }
          if (this.candidateAnswers.length > 0) {
            this.candidateAnswers.pop();
          }
          purgedCount++;
        }
        break;
      }

      const kept = segs.filter((s) => {
        const segRecent = nowMono - s.monotonic_end_ms <= withinMonoMs;
        if (segRecent && matcher(s.text)) {
          purgedCount++;
          return false;
        }
        return true;
      });

      if (kept.length !== segs.length) {
        if (kept.length === 0) {
          this.turns.splice(i, 1);
          if (this.activeCandidateTurnId === turn.turn_id) {
            this.activeCandidateTurnId = null;
          }
          if (this.candidateAnswers.length > 0) {
            this.candidateAnswers.pop();
          }
        } else {
          turn.source_segments = kept;
          let rebuilt = kept[0].text;
          for (let k = 1; k < kept.length; k++) {
            rebuilt = deduplicateRollingBoundary(rebuilt, kept[k].text).merged;
          }
          turn.corrected_transcript = rebuilt;
          turn.raw_transcript = rebuilt;
          turn.monotonic_start_ms = kept[0].monotonic_start_ms;
          turn.monotonic_end_ms = kept[kept.length - 1].monotonic_end_ms;
          if (this.candidateAnswers.length > 0) {
            this.candidateAnswers[this.candidateAnswers.length - 1] = rebuilt;
          }
        }
      }
      break;
    }

    const activeTurn = this.activeCandidateTurnId
      ? this.turns.find((t) => t.turn_id === this.activeCandidateTurnId)
      : undefined;
    return {
      purgedCount,
      remainingText: activeTurn?.corrected_transcript || '',
    };
  }

  getActiveCandidateText(): string {
    if (!this.activeCandidateTurnId) return '';
    return (
      this.turns.find((t) => t.turn_id === this.activeCandidateTurnId)?.corrected_transcript || ''
    );
  }

  recordCandidateAnswer(
    spokenText: string,
    meta?: {
      rawText?: string;
      seq?: number;
      channel?: 'microphone' | 'interviewer_loopback';
      timestampStart?: string;
      timestampEnd?: string;
      monoStartMs?: number;
      monoEndMs?: number;
      confidence?: number;
      interrupted?: boolean;
    }
  ): void {
    this.upsertCandidateResponseSegment(spokenText, meta);
  }

  setScreenSequence(seq: number): void {
    if (Number.isFinite(seq) && seq > 0) {
      this.activeScreenSequence = seq;
    }
  }

  setGenerationId(genId: string): void {
    this.currentGenerationId = genId;
  }

  getSnapshot(): ConversationMemorySnapshot {
    return {
      activeTopic: this.activeTopic,
      activeProject: this.activeProject,
      currentRound: this.currentRound || this.activeTopic || undefined,
      interviewerFeedback: [...this.interviewerFeedback],
      previousQuestions: [...this.previousQuestions],
      turns: [...this.turns],
      compactHistorySummary: this.compactHistorySummary || undefined,
      candidateAnswersCount: this.candidateAnswers.length,
      technicalDecisions: [...this.technicalDecisions],
      explainedConcepts: [...this.explainedConcepts],
      unresolvedFollowUps: [...this.unresolvedFollowUps],
      activeScreenSequence: this.activeScreenSequence,
      currentGenerationId: this.currentGenerationId,
    };
  }

  formatMemoryBlockForPrompt(): string {
    if (!this.activeProject && this.previousQuestions.length === 0 && this.turns.length === 0) {
      return '';
    }
    const recentQs = this.previousQuestions
      .slice(-3)
      .map((q) => `- ${q.question}`)
      .join('\n');
    const parts: string[] = [];
    if (this.currentRound || this.activeTopic) {
      parts.push(`Interview Round / Topic: ${this.currentRound || this.activeTopic}`);
    }
    if (this.activeProject) parts.push(`Active Project: ${this.activeProject}`);
    if (this.technicalDecisions.length) {
      parts.push(`Tech Already Discussed: ${this.technicalDecisions.slice(-6).join(', ')}`);
    }
    if (this.interviewerFeedback.length) {
      parts.push(`Recent Interviewer Feedback: ${this.interviewerFeedback.slice(-2).join(' | ')}`);
    }

    // Concise parent question + aggregated candidate answer continuity for follow-up accuracy
    const lastQ = this.getLastInterviewerTurn();
    if (lastQ) {
      const candSinceParent = this.turns
        .filter((t) => t.speaker === 'CANDIDATE' && t.parent_turn_id === lastQ.turn_id)
        .map((t) => t.corrected_transcript)
        .join(' ')
        .trim();
      const fallbackLatestCand =
        this.candidateAnswers.length > 0 ? this.candidateAnswers[this.candidateAnswers.length - 1] : '';
      const candContext = candSinceParent || fallbackLatestCand;
      parts.push(`Parent Question (${lastQ.turn_id}): ${lastQ.corrected_transcript.slice(0, 220)}`);
      if (candContext) {
        parts.push(`Candidate's Recent Answer: ${candContext.slice(-650)}`);
      }
    } else if (recentQs) {
      parts.push(`Recent Questions:\n${recentQs}`);
    }

    if (this.compactHistorySummary) {
      parts.push(`Earlier Summary: ${this.compactHistorySummary.slice(-240)}`);
    }
    if (this.explainedConcepts.length) {
      parts.push(
        `Already Explained (DO NOT repeat high-level project intro): ${this.explainedConcepts
          .slice(-2)
          .join(' | ')}`
      );
    }
    return parts.join('\n');
  }

  reset(): void {
    this.activeTopic = '';
    this.activeProject = '';
    this.activeProjectDomain = '';
    this.previousQuestions = [];
    this.turns = [];
    this.activeCandidateTurnId = null;
    this.currentRound = '';
    this.interviewerFeedback = [];
    this.compactHistorySummary = '';
    this.turnSeqCounter = 0;
    this.candidateAnswers = [];
    this.technicalDecisions = [];
    this.explainedConcepts = [];
    this.unresolvedFollowUps = [];
    this.activeScreenSequence = 0;
    this.currentGenerationId = '';
  }
}
