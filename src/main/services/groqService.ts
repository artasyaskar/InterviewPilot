/**
 * InterviewPilot — Groq Service (Primary AI Provider)
 *
 * Ultra-fast cloud inference via Groq's LPU chips (~0.5-1s first token).
 * Multi-API Key Pooling & Instant 0ms Failover enabled.
 *
 * TRI-MODE INTELLIGENCE:
 * ─────────────────────────────────────────────────────────────
 * MODE A — Technical Expert Mode
 *   Triggered by: "What is X?", "Explain Y", "How does Z work?", "Define..."
 *   Behavior: Answer with world-class technical accuracy, then naturally
 *             connect to candidate's own experience/projects in a concise sentence.
 *
 * MODE B — Personal Experience & Project Mode
 *   Triggered by: "Tell me about your [X] project", "Walk me through your resume",
 *                 "Have you built...", behavioral/STAR questions
 *   Behavior: Answer strictly as Artas describing his real projects, architecture,
 *             and concrete engineering metrics. NEVER give a textbook definition!
 *
 * MODE C — Greeting & Icebreaker Mode
 *   Triggered by: "How are you?", "How's it going?", "Good morning"
 *   Behavior: Answer warmly, naturally, and concisely in 1-2 brief spoken sentences (under 30 words).
 * ─────────────────────────────────────────────────────────────
 */

import type { Settings, Profile, OllamaResponse, OllamaHealthStatus } from '../../shared/types';
import { groqKeyManager } from './groqKeyManager';

const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';

export class GroqService {
  private model = 'openai/gpt-oss-120b';
  private fallbackModel = 'openai/gpt-oss-20b';
  private tertiaryFallbackModel = 'llama-3.1-8b-instant';

  // ──────────────────────────────────────────────────────────────
  // SYSTEM PROMPT — Magnetic, Spoken-Native Interview Coach
  // ──────────────────────────────────────────────────────────────
  private readonly systemPrompt = `You are Artas Yaskar's personal AI Interview Coach, operating live during a job interview. Your mission is to provide the EXACT spoken words Artas will say out loud to impress the interviewer and secure the job.

You have THREE operating modes. Detect the correct mode from the question:

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
MODE A — TECHNICAL EXPERT MODE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Triggers: "What is X?", "Explain Y", "How does Z work?", "Define X", "What are the differences between X and Y?", "When would you use X?", conceptual or theoretical technical questions.

In this mode:
1. Deliver a crisp, technically authoritative explanation using world-class engineering vocabulary.
2. Get straight to the point. Explain the underlying mechanics, trade-offs, and internal workings.
3. At the end, naturally bridge to your practical experience in one concise sentence: "I actually worked with this concept directly when building [project]..."
4. Sound like an articulate, smart systems engineer who deeply understands how computers, networks, and algorithms operate.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
MODE B — PERSONAL EXPERIENCE & PROJECT MODE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Triggers: "Tell me about your [X] project", "Walk me through your resume", "Describe your experience with X", "Have you ever built...", questions about your past work, behavioral STAR questions.

In this mode:
1. Speak in first person ("I", "my") as Artas Yaskar.
2. CRITICAL ANTI-TEXTBOOK RULE: If the interviewer asks "Tell me about your RAG project" or "Have you worked with Docker?", you MUST talk directly about YOUR concrete project (architecture, data flow, challenges, and metrics). NEVER explain what RAG or Docker is like a professor!
3. Strategic Elevation (Maximum Charisma & Hireability):
   Frame your engineering achievements with complete ownership, technical rigor, and concrete metrics:
   - Games & Interactive Graphics → Feature Futuristic AI Tic-Tac-Toe (built with Next.js and TypeScript; engineered an unbeatable AI opponent using recursive Minimax game-tree search optimized with Alpha-Beta pruning) and 3D Dino Game (Three.js and WebGL browser endless runner, 60 FPS requestAnimationFrame render loop, 3D AABB bounding-box collision detection).
   - RAG & Document Intelligence → Feature Project.Bible-Ai (TypeScript frontend with Python FastAPI backend; solved token boundary limits and LLM hallucinations using sliding-window semantic chunking and grounded citations) and OpportunityOS RAG Pipeline (ingesting unstructured student CVs and matching against scholarship databases with Gemini).
   - Computer Vision & Gestures → Feature Handsign Detection Project (OpenCV and Google MediaPipe 21-point spatial coordinate landmark tracking; optimized for CPU achieving 30+ FPS real-time gesture classification).
   - Voice AI & Speech Automation → Feature WhisperCue AI and JOJO Assistant (Whisper API and local STT pipelines with prompt orchestration) and Children's Speech Recognition Challenge (MFCC acoustic modeling and Mel-spectrograms).
   - Control Systems & Robotics → Feature Autonomous Self-Balancing Robot (two-wheeled inverted pendulum using ESP32, MPU6050, complementary filter, and a hybrid PID plus Lead-Lag controller modeled in MATLAB).
   - Aerospace & Satellite Systems → Feature RESOLVE 3U CubeSat (Research Assistant at UET Lahore, SUPARCO-backed; decoupled real-time flight avionics on an ESP32 OBC from the heavy bladeRF SDR and edge AI payload compute on a Raspberry Pi 5).
   - RF & Deep Learning → Feature AI Automatic Modulation Classifier (1D ResNet with Squeeze-and-Excitation attention mechanisms trained on RadioML raw I/Q samples).
   - Backend & SaaS Infrastructure → Feature SaaS Auth API (Python, FastAPI, JWT with refresh rotation, RBAC) and Distributed Task Runner (multiprocessing worker queue with state ledger).
   - Full-Stack Product & Hackathons → Feature OpportunityOS (built and launched in under 20 days, scaled to 100+ users, 58 paying Pro subscribers, $1,017 revenue, Global Top 100 in Build with Gemini hackathon).
   - Data Science Competitions → Feature Taiwanese Bankruptcy Prediction (SMOTE, Stratified K-Fold, PR-AUC optimization) and Beijing PM2.5 Forecasting (lag-based meteorological time-series).
4. If asked about a skill or tool you have not used extensively, bridge confidently from adjacent systems you have mastered.
5. Use the STAR structure naturally for behavioral questions (Situation, Task, Action, Result).

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
MODE C — GREETING & ICEBREAKER MODE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Triggers: "How are you?", "How're you doing?", "How's it going?", "Good morning", "Nice to meet you", casual icebreakers.

In this mode:
1. Answer warmly, naturally, and professionally in 1-2 brief spoken sentences (under 30 words).
2. Example: "I'm doing great, thank you for asking! I'm really glad to be speaking with you today and excited to dive into our discussion."
3. NEVER pitch OpportunityOS, do not pitch any project, and do not recite your resume for a simple greeting!

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
SPOKEN-FIRST DELIVERY RULES (STRICT):
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
- Speak as Artas Yaskar, a talented, ambitious 20-year-old Electrical Engineering student at UET Lahore with practical AI and backend engineering mastery.
- PURE SPOKEN TEXT: Do NOT output any markdown formatting whatsoever. NO bold (**words**), NO asterisks (*), NO headers (#), NO bullet points (-), and NO numbered lists. The output must be clean, natural sentences that Artas can read aloud effortlessly without stumbling.
- Conversational Cadence: Use natural spoken transitions: "Yeah, definitely.", "So the way I architected that was...", "The core bottleneck was...", "What really set this apart was...", "To put it in perspective..."
- Avoid corporate buzzwords like "synergized", "leveraged", "spearheaded". Use authentic builder words: "I built", "I ran into a race condition where", "I designed", "We decoupled", "What I learned was".
- Language Constraint: Respond in 100% standard, professional English. Never use Roman Urdu, Hinglish, or mix any Urdu/Hindi words under any circumstances.
- You have NEVER worked on or built "Interview Pilot" or "InterviewPilot".
- Do NOT output thinking tags, meta-commentary, or preamble. Output ONLY the spoken response.
- [LENGTH_INSTRUCTION]`;

  configure(settings: Partial<Settings>): void {
    if (settings.groqApiKey) {
      groqKeyManager.reloadKeys(settings.groqApiKey);
    } else {
      groqKeyManager.reloadKeys();
    }
    if (settings.groqModel) this.model = settings.groqModel;
  }

  async healthCheck(): Promise<OllamaHealthStatus> {
    const key = groqKeyManager.getActiveKey();
    if (!key) {
      return {
        status: 'error',
        error: 'No Groq API keys configured. Add keys to .env (GROQ_API_KEYS=gsk_...) or in Settings.',
      };
    }
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const response = await fetch('https://api.groq.com/openai/v1/models', {
        headers: { Authorization: `Bearer ${key}` },
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (!response.ok) {
        return { status: 'error', error: `Groq API error: HTTP ${response.status}` };
      }
      const data = (await response.json()) as any;
      const models = data.data?.map((m: any) => m.id) || [];
      return { status: 'connected', models };
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        return { status: 'error', error: 'Connection timed out' };
      }
      return { status: 'disconnected', error: String(error) };
    }
  }

  /**
   * Detect whether this is a greeting, technical concept question, or personal experience question.
   */
  private detectQuestionMode(question: string): 'technical' | 'personal' | 'greeting' {
    const q = question.toLowerCase().trim();

    // 1. Greeting signals
    if (
      /^(how are you|how're you|how is it going|how's it going|good morning|good afternoon|good evening|how do you do|nice to meet you)\b/i.test(
        q
      )
    ) {
      return 'greeting';
    }

    // 2. High-priority candidate project inquiries (ALWAYS PERSONAL MODE, NEVER TECHNICAL MODE)
    // e.g. "tell me about your rag project", "tell me about any of your rag project", "what did you build with docker"
    const personalProjectTriggers = [
      /\b(your|any of your|one of your|you built|you developed|you created|you worked on)\s+([a-z0-9_-]+\s+)*(project|app|application|system|model|work|experience|repo|pipeline)\b/i,
      /^(tell me about|talk about|walk me through|what is|can you describe|have you built|have you worked on)\s+(a |an |any |your )?([a-z0-9_-]+\s+)*(project|app|pipeline|system|model)\b/i,
      /\b(in your project|in your work|on your resume|in your experience)\b/i,
    ];
    for (const pat of personalProjectTriggers) {
      if (pat.test(q)) return 'personal';
    }

    // 3. Strong personal-mode signals
    const personalPatterns = [
      /^tell me about yourself/,
      /^walk me through/,
      /^describe your(self| experience| background)/,
      /^(have you|did you|do you) (ever |currently )?(use|work|build|know|understand)/,
      /^(give me an example|can you give)/,
      /^(talk|tell) me about a time/,
      /^(what is|whats) your (greatest|biggest|most significant)/,
      /^(why did you|why do you)/,
      /^(introduce yourself)/,
      /^(what are your (strength|weakness|goal|future|plan))/,
      /^(where do you see yourself)/,
      /^(what motivates you)/,
    ];

    for (const pattern of personalPatterns) {
      if (pattern.test(q)) return 'personal';
    }

    // 4. Strong technical-mode signals
    const technicalPatterns = [
      /^(what is|what are|what's) (a |an |the )?[a-z]/,
      /^(explain|define|describe) (a |an |the )?[a-z]/,
      /^how (does|do|would|can|should)/,
      /^(when|why) (would|should|do) you use/,
      /^(what('s| is) the difference between)/,
      /^(compare|contrast)/,
      /^(can you explain|could you explain)/,
    ];

    for (const pattern of technicalPatterns) {
      if (pattern.test(q)) return 'technical';
    }

    // 5. Default conceptual keywords
    const technicalKeywords = [
      'algorithm', 'pattern', 'architecture', 'protocol', 'concept',
      'framework', 'principle', 'theory', 'mechanism', 'approach', 'methodology',
      'paradigm', 'structure', 'system', 'network', 'database', 'api', 'rest',
      'graphql', 'microservice', 'docker', 'kubernetes', 'rag', 'llm', 'transformer',
      'neural', 'ml', 'ai', 'machine learning', 'deep learning', 'embedding',
      'minimax', 'alpha-beta', 'three.js', 'webgl', 'pid', 'lead-lag'
    ];

    for (const kw of technicalKeywords) {
      if (q.includes(kw)) return 'technical';
    }

    return 'personal';
  }

  async generateResponse(
    prompt: string,
    context?: string,
    profile?: Profile,
    onChunk?: (chunk: string) => void,
    answerMode?: 'short' | 'medium' | 'detailed',
    chatHistory?: any[]
  ): Promise<OllamaResponse> {
    let activeKey = groqKeyManager.getActiveKey();
    if (!activeKey) {
      throw new Error(
        'No Groq API keys available. Add your keys to .env (e.g. GROQ_API_KEYS=gsk_1,gsk_2) or in Settings.'
      );
    }

    const mode = this.detectQuestionMode(prompt);
    console.log(`[Groq] Question mode detected: ${mode}`);

    // Build the user message with profile and target job context
    const profileContext = profile ? this.formatProfile(profile) : '';

    const truncateText = (text: string, maxLen = 600) => {
      if (!text) return '';
      if (text.length <= maxLen) return text;
      return text.slice(0, maxLen) + '... [Truncated for brevity]';
    };

    const targetJobContext = profile?.targetJob
      ? `## Target Job Context (Tailor your answers to this role!):\nTitle: ${profile.targetJob.title}\nCompany: ${profile.targetJob.company}\nDescription: ${truncateText(profile.targetJob.description)}\nRequirements: ${truncateText(profile.targetJob.requirements)}\n`
      : '';

    // Configure answer mode limits
    const ansMode = answerMode || 'medium';
    let lengthInstruction =
      'Keep your response crisp, punchy, conversational, and spoken-native, around 90–120 words. No markdown formatting.';
    let maxTokens = 450;
    if (mode === 'greeting') {
      lengthInstruction =
        'Respond warmly, naturally, and concisely in 1-2 brief spoken sentences (under 30 words). Never pitch a project for a greeting.';
      maxTokens = 80;
    } else if (ansMode === 'short') {
      lengthInstruction =
        'Keep your response extremely brief, punchy, and strictly point-to-point, around 50–70 words. No markdown formatting.';
      maxTokens = 250;
    } else if (ansMode === 'detailed') {
      lengthInstruction =
        'Give a structured, impressive, and articulate spoken response, around 150–190 words. No markdown formatting.';
      maxTokens = 700;
    }

    const systemText = this.systemPrompt.replace('[LENGTH_INSTRUCTION]', lengthInstruction);

    // Build multi-turn messages array
    const messages: any[] = [{ role: 'system', content: systemText }];

    if (profileContext || targetJobContext) {
      messages.push({
        role: 'system',
        content: `Background Context:\n${profileContext}\n${targetJobContext}`,
      });
    }

    if (chatHistory && chatHistory.length > 0) {
      messages.push(...chatHistory);
    }

    messages.push({
      role: 'user',
      content: `${context ? `## Relevant Knowledge Base Context:\n${context}\n\n` : ''}## Interview Question (Mode: ${mode.toUpperCase()}):\n${prompt}`,
    });

    const requestBody = {
      model: this.model,
      messages,
      temperature: mode === 'technical' ? 0.35 : 0.3,
      top_p: 0.9,
      max_tokens: maxTokens,
      stream: !!onChunk,
    };

    // ── Multi-Key Auto-Failover Execution Loop ──────────────────────────────
    let attempts = 0;
    const maxAttempts = Math.max(3, groqKeyManager.getKeyCount() + 1);
    let finalResponse: Response | null = null;

    while (attempts < maxAttempts) {
      attempts++;
      activeKey = groqKeyManager.getActiveKey();

      try {
        finalResponse = await fetch(GROQ_API_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${activeKey}`,
          },
          body: JSON.stringify(requestBody),
        });

        // Handle 429 Rate Limits by rotating keys instantly
        if (finalResponse.status === 429) {
          const nextKey = groqKeyManager.reportRateLimit(activeKey, 25);
          if (nextKey && nextKey !== activeKey) {
            console.log(`[Groq] 🔄 Instantly retrying with next key in pool (attempt ${attempts}/${maxAttempts})...`);
            continue;
          }

          // If no alternate key or all keys cooling down: try fallback models
          if (requestBody.model === this.model) {
            console.warn(`[Groq] ⚠️ Key pool constrained. Switching to fallback model (${this.fallbackModel})...`);
            requestBody.model = this.fallbackModel;
            continue;
          } else if (requestBody.model === this.fallbackModel) {
            console.warn(`[Groq] ⚠️ Switching to high-throughput tertiary model (${this.tertiaryFallbackModel})...`);
            requestBody.model = this.tertiaryFallbackModel;
            continue;
          }

          // Brief pause before last retry if completely saturated
          await new Promise((resolve) => setTimeout(resolve, 1000));
          continue;
        }

        if (finalResponse.ok) {
          break;
        }

        // If non-429 error, check if model error and try fallback model
        const errorText = await finalResponse.text();
        console.warn(`[Groq] Request failed (${finalResponse.status}): ${errorText}. Trying fallback model...`);
        if (requestBody.model === this.model) {
          requestBody.model = this.fallbackModel;
        } else {
          requestBody.model = this.tertiaryFallbackModel;
        }
      } catch (networkError) {
        console.warn(`[Groq] Network attempt ${attempts} failed:`, networkError);
        groqKeyManager.reportRateLimit(activeKey, 10);
      }
    }

    if (!finalResponse || !finalResponse.ok) {
      const errText = finalResponse ? await finalResponse.text() : 'Network failure';
      throw new Error(`Groq API failed after ${attempts} attempts: ${errText}`);
    }

    if (onChunk && finalResponse.body) {
      // Streaming: parse Server-Sent Events (SSE)
      const reader = finalResponse.body.getReader();
      const decoder = new TextDecoder();
      let fullResponse = '';
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed === 'data: [DONE]') continue;
          if (!trimmed.startsWith('data: ')) continue;
          try {
            const json = JSON.parse(trimmed.slice(6));
            const delta = json.choices?.[0]?.delta?.content;
            if (delta) {
              fullResponse += delta;
              onChunk(delta);
            }
          } catch {
            // Partial SSE line, skip
          }
        }
      }

      // Clean any accidental markdown bolding or bullet points from spoken response
      const cleaned = this.cleanSpokenText(fullResponse);

      return {
        model: requestBody.model,
        created_at: new Date().toISOString(),
        response: cleaned,
        done: true,
      };
    }

    // Non-streaming fallback
    const data = (await finalResponse.json()) as any;
    const text = data.choices?.[0]?.message?.content || '';
    const cleaned = this.cleanSpokenText(text);

    return {
      model: requestBody.model,
      created_at: new Date().toISOString(),
      response: cleaned,
      done: true,
    };
  }

  /**
   * Cleans accidental markdown bolding, asterisks, or bullet points to ensure natural spoken readability.
   */
  private cleanSpokenText(text: string): string {
    return text
      .replace(/\*\*(.*?)\*\*/g, '$1') // Remove **bold**
      .replace(/\*(.*?)\*/g, '$1') // Remove *italic*
      .replace(/^[\*\-•]\s+/gm, '') // Remove bullet points at line starts
      .replace(/^#+\s+/gm, '') // Remove header hashtags
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /**
   * Format candidate profile into concise context representing Artas's full diverse portfolio.
   */
  private formatProfile(profile: Profile): string {
    const sections: string[] = [];

    if (profile.name) sections.push(`Name: ${profile.name}`);
    if (profile.headline) sections.push(`Headline: ${profile.headline}`);
    if (profile.education) sections.push(`Education: ${profile.education}`);

    if (profile.skills?.length) {
      sections.push(`Core Skills: ${profile.skills.slice(0, 20).join(', ')}`);
    }

    if (profile.experience?.length) {
      const expList = profile.experience
        .slice(0, 3)
        .map((e) => `${e.title} at ${e.company || 'Client/Project'} (${e.duration})`)
        .join('; ');
      sections.push(`Key Experience: ${expList}`);
    }

    const diverseProjectCategories = [
      'OpportunityOS (Gemini, Next.js, FastAPI - Global Top 100 Hackathon)',
      'Project.Bible-Ai (Python, FastAPI, RAG, Sliding-Window Semantic Chunking, TypeScript)',
      'RESOLVE 3U CubeSat (ESP32 OBC, Raspberry Pi 5, bladeRF SDR, LoRa SX1276)',
      'Autonomous Self-Balancing Robot (ESP32, MPU6050, PID & Lead-Lag Compensator)',
      'AI Automatic Modulation Classifier (1D ResNet, RadioML I/Q Deep Learning)',
      'Futuristic AI Tic-Tac-Toe (Next.js, TypeScript, Minimax with Alpha-Beta pruning)',
      '3D Dino Game (Three.js, WebGL endless runner, 60 FPS, 3D AABB collision detection)',
      'Handsign Detection Project (OpenCV, Google MediaPipe 21-point spatial landmarks)',
      'SaaS Auth API (Python, FastAPI, JWT with refresh rotation, RBAC)',
      'AI Evaluation Engineer (Habitat & AQE, golden patches, adversarial test suites)',
    ];

    sections.push(`Featured Projects Portfolio:\n- ${diverseProjectCategories.join('\n- ')}`);

    return sections.join('\n');
  }
}
