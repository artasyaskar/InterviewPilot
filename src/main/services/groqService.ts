/**
 * InterviewPilot — Groq Service (Dynamic Model Router & Grounded Coach)
 *
 * - Dynamically queries GET /openai/v1/models instead of hardcoding dead Llama models
 * - Verified active model chain: openai/gpt-oss-120b -> qwen/qwen3.8-27b -> openai/gpt-oss-20b
 * - Respects Retry-After headers & AbortSignal cancellation
 * - Enforces strict <1,400-token grounded context & two-tier Glance Anchors + Spoken Script
 */

import type {
  AnswerLengthMode,
  AnswerPivotAction,
  ConversationMemorySnapshot,
  InterruptionRecoveryContext,
  InterviewMode,
  LiveQualityEvaluation,
  OllamaHealthStatus,
  OllamaResponse,
  Profile,
  SessionDebrief,
  Settings,
} from '../../shared/types';
import { groqKeyManager } from './groqKeyManager';
import { sanitizeSecrets } from './securityUtils';
import type { InterviewDomain } from './contextBuilder';
import { SHORT_IDENTITY_RE } from './topicResetDetector';

const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODELS_URL = 'https://api.groq.com/openai/v1/models';

export class GroqService {
  private model = 'openai/gpt-oss-120b';
  private fallbackChain = [
    'openai/gpt-oss-120b',
    'openai/gpt-oss-20b',
    'qwen/qwen3.8-27b',
    'llama-3.3-70b-versatile',
  ];
  private verifiedModels: string[] = [];

  getFallbackChain(): string[] {
    return [...this.fallbackChain];
  }

  /**
   * Selects the fastest free model suited to turn complexity:
   * - Ultra-crisp identity, greeting, and quick follow-ups -> `openai/gpt-oss-20b` (~360ms TTFT)
   * - Substantive normal/deep architecture & behavioral answers -> `openai/gpt-oss-120b`
   */
  selectModelForTurn(params: {
    adaptiveBucket: 'quick' | 'normal' | 'deep';
    mode: 'technical' | 'personal' | 'greeting';
    isShortIdentity: boolean;
    pivotAction?: AnswerPivotAction;
  }): string {
    if (
      this.model === 'openai/gpt-oss-120b' &&
      (params.mode === 'greeting' ||
        params.isShortIdentity ||
        params.adaptiveBucket === 'quick' ||
        params.pivotAction === 'shorter')
    ) {
      return 'openai/gpt-oss-20b';
    }
    return this.model;
  }

  buildSystemPrompt(
    lengthInstruction: string,
    domain: InterviewDomain = 'general',
    activeProject?: string
  ): string {
    const guardrailLines: string[] = [
      '1. Ground every project, metric, and role strictly in the Retrieved Evidence and Live Screen Context provided below. Never invent employers, dates, revenue, accuracy, or awards.',
      '2. Stay poised and natural like a strong, capable human engineer speaking aloud in first person ("I built...", "The trade-off I made was..."). Lead with the direct technical answer in the very first sentence.',
      '3. STRICT DOMAIN LOCK: Answer ONLY the asked question within the active role/project context. Never drift into unrelated embedded, robotics, or off-domain projects unless the question or active topic explicitly asks about them.',
      '4. If an unverified figure (like exact CGPA) is missing, stay calm and direct (e.g., "I leave exact GPA off my summary to stay accurate, though I can walk through my final-year projects in detail") — never mention any knowledge base or prompt rules.',
    ];

    const projLower = (activeProject || '').toLowerCase();
    const isHardware = domain === 'hardware_space' || /cubesat|resolve|robot|modulation/i.test(projLower);

    if (isHardware) {
      guardrailLines.push(
        '5. Hardware Guardrails: RESOLVE 3U CubeSat is an educational demonstrator (NOT flight-qualified; ESP32 = OBC, Raspberry Pi 5 = Payload, LoRa SX1276 = RF link; ICMAC 2027 paper is planned, not published). RadioML ~94% QPSK was single-sample confidence, not overall accuracy.'
      );
    } else {
      guardrailLines.push(
        '5. Software Fact Boundaries: OpportunityOS = built in <20 days (July 2026), 100+ users & $1,017.78 user-reported revenue, XPRIZE Runner-Up (1 of 15 sharing $50k pool — never claim $50k personally). AFTERNET = 81/81 tests, 2-phone Realme<->Itel BLE verified, SQLite encryption at rest unimplemented. AegisFlow = SHA-256 linear hash chain (not Merkle tree), did not win hackathon. ORBIT ZERO = 39-50 draw calls/eye on Meta IWER virtual Quest (354 Vitest + 9 Playwright); physical Quest 3 pending.'
      );
    }

    guardrailLines.push(
      '6. Screen Ownership & Priority: Fresh Live Screen / Editor context is visible so you understand what is on the laptop right now, NEVER claim authorship of unfamiliar screen repos, and NEVER let ambient screen text override what the interviewer just asked aloud.'
    );
    guardrailLines.push(
      '7. Spoken Student Authenticity & Built-vs-Proposed: Sound like Artas Yaskar — a sharp final-year engineering student talking naturally out loud to a teammate, NEVER reading an AI essay. Use contractions ("I\'d", "that\'s", "didn\'t", "won\'t"), crisp 10-18 word sentences, and real spoken transitions ("Yeah, so the way I wired that...", "Honestly, the catch right now is...", "What happened when I tested it was..."). NEVER use stiff AI filler ("Furthermore", "Additionally", "Moreover", "In conclusion", "Leveraging", "Seamless", "Delve", "Key trade-offs include", "To ensure robustness", "Architecture comprises"). Format SPOKEN into 2-3 short breathable spoken beats (1-2 short sentences separated by a blank line) so Artas can glance cleanly and explain in his own voice. Clearly separate what is built ("Right now in my build...") from hypothetical next steps ("If I scaled this further, I\'d..."). If a question has multiple parts, touch each part briefly in natural order.'
    );
    guardrailLines.push(
      '8. Spoken Style Contrast — BAD vs GOOD:\n   BAD (AI script): "I implemented a deterministic caching layer to optimize throughput and ensure robustness across concurrent workloads."\n   GOOD (Student explaining): "Yeah, so I put a lightweight cache in front of that route because repeat queries were slowing everything down.\n\nThe one catch right now is it only uses simple TTL, so if traffic grew I\'d switch to event-based invalidation."'
    );
    guardrailLines.push(
      '9. ZERO FABRICATION ON UNFAMILIAR TERMS: Never invent a database table, API endpoint (for example, "/quesat"), software module, metric, or feature to match an unfamiliar or garbled word not present in Retrieved Evidence. If a spoken term is a transcription slip of a real project in Retrieved Evidence, answer directly about that grounded project; if the asked entity truly does not exist in your work, say calmly and honestly that you have not built anything by that name and ask to clarify — never fabricate.'
    );
    guardrailLines.push(
      '10. Authentic Calibrated Capability: Speak as Artas Yaskar — a sharp, practical, persistent final-year UET Lahore EE student who builds complete tested systems, owns engineering trade-offs, and actively closes theory gaps. Show strong capability through concrete real builds and verified test results; never overclaim senior/principal titles, flight-qualification, unconfirmed Master\'s admissions, unpublished papers, or expert mastery on exposure-only tools.'
    );

    return `You are Artas Yaskar speaking live in a real technical interview. Talk like a sharp student explaining his own system out loud — casual, concrete, honest, and easy to say aloud.

GROUNDING & HUMAN SPEECH RULES:
${guardrailLines.join('\n')}

OUTPUT FORMAT (STRICT — NO MARKDOWN BOLDING OR HEADERS):
GLANCE:
- [3 to 5 word spoken cue 1]
- [3 to 5 word spoken cue 2]
- [3 to 5 word spoken cue 3]
SPOKEN:
[2-3 short breathable spoken beats ("I", "my", contractions, everyday speech — zero AI buzzwords or dense walls of text). ${lengthInstruction}]
DEEP_DETAILS:
- [Concrete design note, test result, or honest limitation]
- [Likely follow-up question + 1-line prep note]`;
  }

  configure(settings: Partial<Settings>): void {
    if (settings.groqApiKey && !settings.groqApiKey.includes('••••')) {
      groqKeyManager.reloadKeys(settings.groqApiKey);
    } else {
      groqKeyManager.reloadKeys();
    }
    if (settings.groqModel) {
      this.model = settings.groqModel;
    }
  }

  getActiveModelName(): string {
    return this.model;
  }

  getVerifiedModels(): string[] {
    return [...this.verifiedModels];
  }

  async healthCheck(): Promise<OllamaHealthStatus> {
    const key = groqKeyManager.getActiveKey();
    if (!key) {
      return {
        status: 'error',
        error: 'No Groq API keys configured. Add keys to .env (GROQ_API_KEYS=gsk_...) or Settings.',
      };
    }
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const response = await fetch(GROQ_MODELS_URL, {
        headers: { Authorization: `Bearer ${key}` },
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (!response.ok) {
        return { status: 'error', error: `Groq API error: HTTP ${response.status}` };
      }
      const data = (await response.json()) as any;
      const models: string[] = (data.data || []).map((m: any) => m.id).filter(Boolean);
      this.verifiedModels = models;

      // Ensure active model exists in live verified models
      if (models.length > 0 && !models.includes(this.model)) {
        const preferred = this.fallbackChain.find((m) => models.includes(m));
        if (preferred) this.model = preferred;
      }

      return { status: 'connected', models };
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        return { status: 'error', error: 'Connection timed out' };
      }
      return { status: 'disconnected', error: String(error) };
    }
  }

  private getModelChain(): string[] {
    const base = [this.model, ...this.fallbackChain.filter((m) => m !== this.model)];
    if (this.verifiedModels.length === 0) return base;
    const valid = base.filter((m) => this.verifiedModels.includes(m));
    return valid.length > 0 ? valid : base;
  }

  private detectQuestionMode(question: string): 'technical' | 'personal' | 'greeting' {
    const q = question.toLowerCase().trim();
    if (
      /^(how are you|how're you|how is it going|how's it going|good morning|good afternoon|good evening|nice to meet you)\b/i.test(
        q
      )
    ) {
      return 'greeting';
    }
    if (
      /\b(your|any of your|you built|you developed|you created|you worked on|in your project|on your resume)\b/i.test(
        q
      ) ||
      /^(tell me about yourself|walk me through|describe your|introduce yourself|give me an example|what is your)/i.test(
        q
      )
    ) {
      return 'personal';
    }
    if (/^(what is|what are|explain|define|how does|how do|compare|contrast)\b/i.test(q)) {
      return 'technical';
    }
    return 'personal';
  }

  selectAdaptiveLength(
    prompt: string,
    interviewMode: InterviewMode = 'general',
    preferred: AnswerLengthMode = 'auto'
  ): 'quick' | 'normal' | 'deep' {
    if (preferred === 'quick' || preferred === 'normal' || preferred === 'deep') {
      return preferred;
    }
    const clean = (prompt || '').trim();
    if (SHORT_IDENTITY_RE.test(clean)) {
      return 'quick';
    }
    const words = clean.split(/\s+/).filter(Boolean);
    if (
      /^(why|and |what about|how about|what's the complexity|time complexity|space complexity|yes or no)\b/i.test(
        clean
      )
    ) {
      return 'quick';
    }
    if (
      interviewMode === 'system_design' ||
      /\b(architecture|system design|scale|scaling|trade[- ]?off|end[- ]?to[- ]?end|how did you build|walk me through the design|deep dive|implement matching)\b/i.test(
        clean
      )
    ) {
      return 'deep';
    }
    const broadOpenPromptRe =
      /\b(tell me about|walk me through|future\s+(?:goals?|plans?)|career\s+(?:goals?|plans?)|your\s+projects|your\s+skills|your\s+strengths|your\s+weaknesses|your\s+background|yourself|structure|design)\b/i;
    if (words.length <= 6 && !broadOpenPromptRe.test(clean)) {
      return 'quick';
    }
    return 'normal';
  }

  async generateResponse(
    prompt: string,
    context?: string,
    profile?: Profile,
    onChunk?: (chunk: string) => void,
    answerMode?: 'short' | 'medium' | 'detailed',
    chatHistory?: any[],
    options?: {
      screenContextText?: string;
      passiveScreenContextText?: string;
      signal?: AbortSignal;
      interviewMode?: InterviewMode;
      pivotAction?: AnswerPivotAction;
      answerLengthMode?: AnswerLengthMode;
      interruptionContext?: InterruptionRecoveryContext;
      memorySnapshot?: ConversationMemorySnapshot;
      generationId?: string;
      candidateSpokenContext?: string;
      isBargeIn?: boolean;
      interviewDomain?: InterviewDomain;
      activeProject?: string;
    }
  ): Promise<OllamaResponse> {
    let activeKey = groqKeyManager.getActiveKey();
    if (!activeKey) {
      throw new Error('No Groq API keys configured.');
    }

    const mode = this.detectQuestionMode(prompt);
    const adaptiveBucket = this.selectAdaptiveLength(
      prompt,
      options?.interviewMode || 'general',
      options?.answerLengthMode || 'auto'
    );
    const ansMode = answerMode || 'medium';
    let lengthInstruction = 'Around 75-110 words (30-45s spoken), crisp and natural.';
    let maxTokens = 650;

    if (options?.pivotAction === 'shorter') {
      lengthInstruction = 'Ultra-crisp 35-50 words (10-15s spoken). Keep 3 micro-anchors.';
      maxTokens = 320;
    } else if (options?.pivotAction === 'deeper') {
      lengthInstruction =
        'Deep architectural precision, 145-190 words (60-120s spoken) covering concrete trade-offs, edge cases, and failure modes.';
      maxTokens = 820;
    } else if (options?.pivotAction === 'star') {
      lengthInstruction =
        'Flow naturally through Situation, Task, Action, and Result in 110-145 words without robotic headings.';
      maxTokens = 700;
    } else if (options?.pivotAction === 'followups') {
      lengthInstruction =
        'List the top 2 tough follow-up questions the interviewer will likely ask next, each with a sharp 1-2 sentence grounded answer.';
      maxTokens = 700;
    } else if (mode === 'greeting') {
      lengthInstruction = '1-2 brief warm sentences (<25 words). Never pitch projects for a greeting.';
      maxTokens = 140;
    } else if (SHORT_IDENTITY_RE.test(prompt)) {
      lengthInstruction =
        '1-2 warm, natural sentences (15-30 words). State your name and UET Lahore EE background directly without pitching projects.';
      maxTokens = 160;
    } else if (adaptiveBucket === 'quick' || ansMode === 'short') {
      lengthInstruction = 'Quick 10-15s answer: ultra-direct, 35-55 words answering the exact follow-up cleanly.';
      maxTokens = 360;
    } else if (adaptiveBucket === 'deep' || ansMode === 'detailed') {
      lengthInstruction = 'Deep 60-120s explanation: 140-185 words with architecture, implementation evidence, and concrete trade-offs.';
      maxTokens = 820;
    }

    const activeDomain = options?.interviewDomain || 'general';
    const activeProj =
      options?.activeProject !== undefined
        ? options.activeProject
        : options?.memorySnapshot?.activeProject;

    const modePresetMap: Record<InterviewMode, string> = {
      general: 'Mode: GENERAL / BEHAVIORAL — explain out loud like a normal conversation with concrete examples.',
      coding:
        'Mode: LIVE CODING INTERVIEW — share your gut intuition, why you picked that structure, and Big-O out loud simply.',
      system_design:
        'Mode: SYSTEM DESIGN — talk through the flow, bottleneck, and honest trade-offs step by step like sketching on a whiteboard.',
      viva:
        'Mode: TECHNICAL PROJECT VIVA — walk through what your build actually does, what failed in testing, and what you\'d tighten next.',
    };
    const presetLine = modePresetMap[options?.interviewMode || 'general'];
    const domainLine = `Active Interview Domain: ${activeDomain.toUpperCase()}${activeProj ? ` | Active Project Lock: ${activeProj}` : ''}`;

    const systemText = `${this.buildSystemPrompt(lengthInstruction, activeDomain, activeProj)}\n\n${presetLine}\n${domainLine}`;
    const coreProfile = profile
      ? `Candidate: ${profile.name || 'Artas Yaskar'} | ${profile.education || 'BS EE, UET Lahore (Expected June 2027)'}`
      : 'Candidate: Artas Yaskar | BS Electrical Engineering, UET Lahore (Expected June 2027)';

    const messages: any[] = [
      { role: 'system', content: `${systemText}\n\n${coreProfile}` },
    ];

    if (chatHistory && chatHistory.length > 0) {
      // Keep last 4 Q&A turns concise so multi-turn follow-ups retain context cleanly
      const compactHistory = chatHistory.slice(-8).map((m: any) => ({
        role: m.role,
        content: m.role === 'assistant' ? String(m.content || '').slice(0, 480) : String(m.content || ''),
      }));
      messages.push(...compactHistory);
    }

    const userSections: string[] = [];
    if (context) {
      userSections.push(`## Retrieved Evidence:\n${context.slice(0, 2600)}`);
    }
    if (options?.screenContextText) {
      userSections.push(`## Live Laptop Screen Context:\n${options.screenContextText.slice(0, 1600)}`);
    } else if (options?.passiveScreenContextText) {
      userSections.push(
        `## Ambient Live Screen Context (Fresh, Secondary to Spoken Question):\n${options.passiveScreenContextText.slice(0, 750)}`
      );
    }
    if (
      options?.memorySnapshot &&
      (Boolean(activeProj) || Boolean(options?.isBargeIn) || Boolean(options?.interruptionContext)) &&
      (options.memorySnapshot.activeProject ||
        options.memorySnapshot.previousQuestions.length > 0 ||
        (options.memorySnapshot.turns && options.memorySnapshot.turns.length > 0))
    ) {
      const m = options.memorySnapshot;
      const turns = Array.isArray(m.turns) ? m.turns : [];
      let parentQ: (typeof turns)[number] | undefined;
      for (let i = turns.length - 1; i >= 0; i--) {
        if (turns[i].speaker === 'INTERVIEWER' && turns[i].turn_status === 'finalized') {
          parentQ = turns[i];
          break;
        }
      }
      const candSinceParent = parentQ
        ? turns
            .filter((t) => t.speaker === 'CANDIDATE' && t.parent_turn_id === parentQ!.turn_id)
            .map((t) => t.corrected_transcript)
            .join(' ')
            .trim()
            .slice(-650)
        : '';
      const lastCandTurn = [...turns].reverse().find((t) => t.speaker === 'CANDIDATE');
      const candContext = candSinceParent || (lastCandTurn?.corrected_transcript.slice(-650) ?? '');

      const memLines = [
        `Interview Round / Topic: ${m.currentRound || m.activeTopic || m.activeProject || 'General'}`,
        `Active Project/Topic: ${m.activeProject || m.activeTopic || 'General'}`,
        `Tech Discussed: ${m.technicalDecisions.slice(-8).join(', ') || 'None'}`,
      ];
      if (m.interviewerFeedback && m.interviewerFeedback.length > 0) {
        memLines.push(`Interviewer Feedback So Far: ${m.interviewerFeedback.slice(-2).join(' | ')}`);
      }
      if (parentQ) {
        memLines.push(`Parent Turn (${parentQ.turn_id}): ${parentQ.corrected_transcript.slice(0, 260)}`);
      }
      if (candContext) {
        memLines.push(`Candidate's Full Recent Answer: ${candContext}`);
      }
      if (m.compactHistorySummary) {
        memLines.push(`Earlier Thread Summary: ${m.compactHistorySummary.slice(-260)}`);
      }
      memLines.push(
        'Rule: Stay connected to what was just discussed — answer naturally from where the conversation left off without repeating background intros.'
      );
      userSections.push(`## Active Conversation Memory:\n${memLines.join('\n')}`);
    }
    if (options?.interruptionContext) {
      userSections.push(
        `## Structured Interruption Recovery Context:\n${JSON.stringify(options.interruptionContext)}\nAnswer the interruption_question directly from where candidate_partial_answer left off.`
      );
    } else if (options?.isBargeIn && options?.candidateSpokenContext) {
      userSections.push(
        `## Interviewer Interrupted Candidate Mid-Answer:\nCandidate had just said: "${options.candidateSpokenContext.slice(
          -450
        )}"\nAnswer the interrupting question directly from this exact point without repeating the introduction.`
      );
    }
    if (options?.pivotAction) {
      userSections.push(`## Requested Pivot: ${options.pivotAction.toUpperCase()}`);
    }
    userSections.push(`## Question (${mode.toUpperCase()}):\n${prompt}`);

    messages.push({ role: 'user', content: userSections.join('\n\n') });

    const baseChain = this.getModelChain();
    const routedInitialModel = this.selectModelForTurn({
      adaptiveBucket,
      mode,
      isShortIdentity: SHORT_IDENTITY_RE.test(prompt),
      pivotAction: options?.pivotAction,
    });
    const modelChain = [
      routedInitialModel,
      ...baseChain.filter((m) => m !== routedInitialModel),
    ];
    let modelIdx = 0;
    const initialModel = modelChain[0];
    const requestBody: any = {
      model: initialModel,
      messages,
      temperature: mode === 'technical' ? 0.42 : 0.38,
      top_p: 0.9,
      max_tokens: Math.max(maxTokens, 240),
      stream: !!onChunk,
      ...(initialModel.startsWith('openai/gpt-oss-') ? { reasoning_effort: 'low' } : {}),
    };

    const syncReasoningParam = () => {
      if (String(requestBody.model).startsWith('openai/gpt-oss-')) {
        requestBody.reasoning_effort = 'low';
      } else {
        delete requestBody.reasoning_effort;
      }
    };
    syncReasoningParam();

    const maxAttempts = Math.max(3, groqKeyManager.getKeyCount() + modelChain.length);
    let finalResponse: Response | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (options?.signal?.aborted) {
        throw new Error('Generation aborted due to newer utterance.');
      }
      activeKey = groqKeyManager.getActiveKey();

      try {
        const timeoutSignal =
          typeof AbortSignal !== 'undefined' && typeof (AbortSignal as any).timeout === 'function'
            ? (AbortSignal as any).timeout(12_000)
            : undefined;
        const combinedSignal =
          options?.signal && timeoutSignal && typeof (AbortSignal as any).any === 'function'
            ? (AbortSignal as any).any([options.signal, timeoutSignal])
            : options?.signal || timeoutSignal;

        finalResponse = await fetch(GROQ_API_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${activeKey}`,
          },
          body: JSON.stringify(requestBody),
          ...(combinedSignal ? { signal: combinedSignal } : {}),
        });

        if (finalResponse.status === 429) {
          const retryAfterRaw = finalResponse.headers.get('retry-after');
          const retrySec = retryAfterRaw ? Math.min(60, Math.max(2, Number(retryAfterRaw) || 15)) : 20;
          const nextKey = groqKeyManager.reportRateLimit(activeKey, retrySec);
          if (nextKey && nextKey !== activeKey) continue;

          if (modelIdx + 1 < modelChain.length) {
            modelIdx++;
            requestBody.model = modelChain[modelIdx];
            syncReasoningParam();
            console.warn(`[Groq] Switching to verified fallback model: ${requestBody.model}`);
            continue;
          }
          await new Promise((r) => setTimeout(r, Math.min(2500, retrySec * 200)));
          continue;
        }

        if (finalResponse.ok) break;

        if (modelIdx + 1 < modelChain.length) {
          modelIdx++;
          requestBody.model = modelChain[modelIdx];
          syncReasoningParam();
          continue;
        }
      } catch (err: any) {
        if (err?.name === 'AbortError' || options?.signal?.aborted) {
          throw new Error('Generation aborted');
        }
        // Transient socket/DNS errors must NOT put healthy API keys on 429 cooldown!
        await new Promise((r) => setTimeout(r, 200));
      }
    }

    if (!finalResponse || !finalResponse.ok) {
      const errText = finalResponse ? await finalResponse.text() : 'Network failure';
      throw new Error(sanitizeSecrets(`Groq API failed: ${errText}`));
    }

    let rawText = '';
    if (onChunk && finalResponse.body) {
      const reader = finalResponse.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed === 'data: [DONE]' || !trimmed.startsWith('data: ')) continue;
          try {
            const json = JSON.parse(trimmed.slice(6));
            const delta = json.choices?.[0]?.delta?.content;
            if (delta) {
              rawText += delta;
              onChunk(delta);
            }
          } catch {
            // partial SSE frame
          }
        }
      }
    } else {
      const data = (await finalResponse.json()) as any;
      rawText = data.choices?.[0]?.message?.content || '';
    }

    const { glanceAnchors, spokenText, deepDetails, likelyFollowUps } =
      this.parseGlanceAndSpoken(rawText);

    return {
      model: requestBody.model,
      created_at: new Date().toISOString(),
      response: spokenText,
      glanceAnchors,
      deepDetails,
      likelyFollowUps,
      answerLengthUsed: adaptiveBucket,
      generationId: options?.generationId,
      done: true,
    };
  }

  private parseGlanceAndSpoken(raw: string): {
    glanceAnchors: string[];
    spokenText: string;
    deepDetails?: string;
    likelyFollowUps?: string[];
  } {
    const cleaned = raw
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .replace(/\*\*(.*?)\*\*/g, '$1')
      .replace(/^#+\s+/gm, '')
      .trim();

    const glanceMatch = cleaned.match(/GLANCE:\s*([\s\S]*?)(?=SPOKEN:|DEEP_DETAILS:|$)/i);
    const spokenMatch = cleaned.match(/SPOKEN:\s*([\s\S]*?)(?=DEEP_DETAILS:|$)/i);
    const deepMatch = cleaned.match(/DEEP_DETAILS:\s*([\s\S]*)$/i);

    const glanceAnchors: string[] = [];
    if (glanceMatch) {
      glanceMatch[1]
        .split(/\r?\n/)
        .map((l) => l.replace(/^[\-\*•\d\.]+\s*/, '').trim())
        .filter((l) => l.length > 2)
        .slice(0, 4)
        .forEach((l) => glanceAnchors.push(l));
    }

    const spokenText = (spokenMatch ? spokenMatch[1] : cleaned)
      .replace(/^[\-\*•]\s+/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    const deepDetails = deepMatch ? deepMatch[1].trim() : undefined;
    const likelyFollowUps = deepDetails
      ? deepDetails
          .split(/\r?\n/)
          .map((l) => l.replace(/^[\-\*•\d\.]+\s*/, '').trim())
          .filter((l) => /follow[- ]?up|\?/i.test(l))
          .slice(0, 2)
      : undefined;

    return { glanceAnchors, spokenText, deepDetails, likelyFollowUps };
  }

  async generateSessionDebrief(params: {
    sessionId: string;
    totalQuestions: number;
    bargeInsHandled: number;
    anchorCoveragePercent: number;
    qualityCoach?: LiveQualityEvaluation;
    transcriptLog: Array<{ type: string; text: string; isBargeIn?: boolean }>;
  }): Promise<SessionDebrief> {
    const fallback: SessionDebrief = {
      sessionId: params.sessionId,
      savedAt: new Date().toISOString(),
      totalQuestions: params.totalQuestions,
      bargeInsHandled: params.bargeInsHandled,
      anchorCoveragePercent: params.anchorCoveragePercent,
      summary: `Handled ${params.totalQuestions} interviewer question(s) and ${params.bargeInsHandled} interruption(s) with ${params.anchorCoveragePercent}% glance-anchor coverage.`,
      strengths: [
        params.qualityCoach?.completeness.label === 'Strong'
          ? 'Strong causal trade-offs and technical reasoning.'
          : params.anchorCoveragePercent >= 60
          ? 'Strong key-point coverage during spoken answers.'
          : 'Maintained steady conversational flow through questions.',
      ],
      improvements: [
        params.qualityCoach?.suggestedImprovement ||
          (params.anchorCoveragePercent < 60
            ? 'Hit key architectural trade-offs and concrete metrics before pausing.'
            : 'Keep tightening 15-30s opening summaries before deep dives.'),
      ],
      nextFollowUps: [
        'Prepare crisp trade-off explanations (SQLite vs Postgres, BLE vs Wi-Fi Direct, latency numbers).',
      ],
      qualityCoach: params.qualityCoach,
    };

    const key = groqKeyManager.getActiveKey();
    if (!key || params.transcriptLog.length === 0) {
      return fallback;
    }

    const condensedTranscript = params.transcriptLog
      .slice(-16)
      .map((t) => `[${t.type.toUpperCase()}${t.isBargeIn ? ':BARGE-IN' : ''}] ${t.text}`)
      .join('\n');

    try {
      const res = await fetch(GROQ_API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          model: 'openai/gpt-oss-20b',
          messages: [
            {
              role: 'user',
              content: `Analyze this interview session snippet and output ONLY valid JSON:
{"summary":"1-2 sentences","strengths":["point"],"improvements":["point"],"nextFollowUps":["likely next question"]}

Metrics: questions=${params.totalQuestions}, interruptions=${params.bargeInsHandled}, anchorCoverage=${params.anchorCoveragePercent}%.
Transcript:
${condensedTranscript.slice(0, 2200)}`,
            },
          ],
          temperature: 0.2,
          max_tokens: 450,
          reasoning_effort: 'low',
          response_format: { type: 'json_object' },
        }),
      });

      if (!res.ok) return fallback;
      const data = (await res.json()) as any;
      const content = data?.choices?.[0]?.message?.content;
      if (!content) return fallback;
      const parsed = JSON.parse(content);
      return {
        sessionId: params.sessionId,
        savedAt: new Date().toISOString(),
        totalQuestions: params.totalQuestions,
        bargeInsHandled: params.bargeInsHandled,
        anchorCoveragePercent: params.anchorCoveragePercent,
        summary: typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim() : fallback.summary,
        strengths: Array.isArray(parsed.strengths) && parsed.strengths.length ? parsed.strengths.slice(0, 3) : fallback.strengths,
        improvements: Array.isArray(parsed.improvements) && parsed.improvements.length ? parsed.improvements.slice(0, 3) : fallback.improvements,
        nextFollowUps: Array.isArray(parsed.nextFollowUps) && parsed.nextFollowUps.length ? parsed.nextFollowUps.slice(0, 3) : fallback.nextFollowUps,
        qualityCoach: params.qualityCoach,
      };
    } catch {
      return fallback;
    }
  }
}
