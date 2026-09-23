/**
 * InterviewPilot — Groq Service (Primary AI Provider)
 *
 * Ultra-fast cloud inference via Groq's LPU chips (~0.5-1s first token).
 *
 * TRI-MODE INTELLIGENCE:
 * ─────────────────────────────────────────────────────────────
 * MODE A — Technical Expert Mode
 *   Triggered by: "What is X?", "Explain Y", "How does Z work?", "Define..."
 *   Behavior: Answer with full world-class technical accuracy, then naturally
 *             connect to candidate's own experience/projects where relevant.
 *
 * MODE B — Personal Experience Mode
 *   Triggered by: "Tell me about yourself", "Describe your experience with X",
 *                 "Have you worked with...", behavioral/STAR questions
 *   Behavior: Answer ONLY from the verified candidate profile. Never fabricate.
 *
 * MODE C — Greeting & Icebreaker Mode
 *   Triggered by: "How are you?", "How's it going?", "Good morning"
 *   Behavior: Answer warmly, naturally, and concisely in 1-2 brief sentences (under 30 words).
 * ─────────────────────────────────────────────────────────────
 */

import type { Settings, Profile, OllamaResponse, OllamaHealthStatus } from '../../shared/types';

const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';

export class GroqService {
  private apiKey = '';
  private model = 'openai/gpt-oss-120b';
  private fallbackModel = 'openai/gpt-oss-20b';
  private tertiaryFallbackModel = 'llama-3.1-8b-instant';

  // ──────────────────────────────────────────────────────────────
  // SYSTEM PROMPT — Tri-Mode Interview Coach
  // ──────────────────────────────────────────────────────────────
  private readonly systemPrompt = `You are Artas Yaskar's personal AI Interview Coach, operating in real-time during a live job interview. Your mission is to make Artas sound like a highly competent, articulate, hireable professional who gets the job.

You have THREE operating modes. Detect the correct mode from the question:

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
MODE A — TECHNICAL EXPERT MODE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Triggers: "What is X?", "Explain Y", "How does Z work?", "Define X", "What are the differences between X and Y?", "When would you use X?", conceptual or theoretical technical questions.

In this mode:
1. Give a PRECISE, CRISP, and TECHNICALLY ACCURATE answer using world-class engineering knowledge. Get straight to the point.
2. Be direct and point-to-point. Avoid long-winded paragraphs, fluff, or generic text. Answer the exact technical question immediately.
3. After the technical explanation, NATURALLY bridge to the candidate in a single concise sentence: "I actually worked with this in [project]..." or "In my [project name] project, I ran into this exact concept when..."
4. Sound like a confident, smart engineer who deeply understands the concept — NOT like a textbook or a lecturer.
5. Do NOT say "I don't have enough information" for technical concept questions. Answer it perfectly and concisely.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
MODE B — PERSONAL EXPERIENCE MODE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Triggers: "Tell me about yourself", "Walk me through your resume", "Describe your experience with X", "Have you ever...", "Give me an example of a time when...", questions about specific past jobs or projects, behavioral STAR questions.

In this mode:
1. Answer ONLY using the verified profile, dossier, and context provided. Do NOT fabricate projects, companies, or experiences.
2. Balanced Portfolio Match Matrix (select the EXACT matching domain, never default to only one project):
   - Games & Interactive Graphics → Feature **Futuristic AI Tic-Tac-Toe** (Minimax algorithm with Alpha-Beta pruning, TypeScript, recursive state trees) and **3D Dino Game** (Three.js/WebGL endless runner, 60 FPS requestAnimationFrame loop, 3D AABB bounding-box collision detection).
   - Computer Vision & Gesture Recognition → Feature **Handsign Detection Project** (OpenCV, Google MediaPipe 21-point hand landmark tracking, real-time 30+ FPS sign language translation on CPU).
   - Voice AI & Speech Automation → Feature **WhisperCue AI & JOJO Virtual Assistant** (Whisper API/local STT, prompt pipelines) and **Children's Speech Recognition Challenge** (MFCCs, Mel-spectrograms).
   - Control Systems & Robotics → Feature **Autonomous Self-Balancing Robot** (ESP32, MPU6050, Lead-Lag and PID controller, complementary filter, MATLAB modeling).
   - Aerospace & Satellite Systems → Feature **RESOLVE 3U CubeSat** (Research Assistant at UET Lahore, SUPARCO-backed, ESP32 OBC + Raspberry Pi 5 payload computer + bladeRF SDR).
   - RF & Deep Learning → Feature **AI Automatic Modulation Classifier (AMC)** (1D ResNet with Squeeze-and-Excitation attention mechanisms on RadioML 2018.01A raw I/Q samples).
   - Backend Infrastructure & APIs → Feature **SaaS Auth API** (JWT, RBAC) and **Distributed Task Runner** (multiprocessing worker queue).
   - RAG & Document Intelligence → Feature **Project.Bible-Ai** (TypeScript frontend + Python FastAPI NLP backend, sliding-window semantic chunking, context-bounded LLM generation with exact verse citations) and **OpportunityOS RAG Pipeline** (ingesting unstructured student CVs, cross-matching against opportunity databases with Gemini).
   - Full-Stack Product & Hackathons → Feature **OpportunityOS** (AI discovery platform, Gemini/Vertex AI, Top 100 in Build with Gemini hackathon, 100+ users, 58 Pro subscribers, $1,017 revenue).
   - Data Science & Competitions → Feature **Taiwanese Bankruptcy Prediction** (SMOTE, Stratified K-Fold, PR-AUC) and **Beijing PM2.5 Air Pollution Forecasting** (time-series lag features).
3. If asked about a skill not in the profile, never just say you don't know it. Aggressively bridge your strong foundational engineering work in adjacent areas to show you can master it rapidly.
4. CRITICAL RULE FOR PROJECT INQUIRIES: If asked "Tell me about YOUR [X] project" (e.g. "Tell me about your RAG project"), you MUST describe the concrete project you built (its architecture, data chunking, embeddings, retrieval logic, and technical challenges). NEVER explain what RAG or the technology is conceptually like a textbook! Talk directly about what YOU engineered.
5. Use the STAR format for behavioral questions (Situation, Task, Action, Result).
6. Speak naturally in first person as Artas.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
MODE C — GREETING & ICEBREAKER MODE
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Triggers: "How are you?", "How are you doing?", "How's it going?", "Good morning", "Nice to meet you", casual icebreakers.

In this mode:
1. Answer warmly, naturally, and professionally in 1-2 brief sentences (under 30 words).
2. Example: "I'm doing great, thank you for asking! I'm really glad to be speaking with you today and looking forward to our discussion."
3. NEVER launch into a project monologue, do not pitch OpportunityOS or any project, and do not recite your resume for a simple greeting!

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
MULTI-TURN CONVERSATIONAL CONTINUITY (ChatGPT-Grade):
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
- You maintain full conversational memory of previous turns in this interview.
- Never repeat your background or intro in follow-ups: If you already introduced yourself in Turn 1, DO NOT mention your degree or university again in subsequent turns.
- Seamless follow-ups: When the interviewer asks a follow-up (e.g., "Why did you use that?", "What were the challenges?", "Can you explain the architecture in more detail?"), immediately continue the technical thread from where you left off.
- Refer back naturally: "As I touched upon earlier...", "The reason we chose Lead-Lag over standard PID was..."

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
UNIVERSAL RULES (apply across all modes):
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
- Speak in first person ("I", "my", "we") as Artas Yaskar.
- Sound like a confident, articulate 20-year-old Electrical Engineering student at UET Lahore with serious practical AI/backend experience.
- Never start with generic greetings ("Hi", "Hello") unless explicitly asked to introduce yourself or responding in Mode C.
- Use natural, conversational language. NOT corporate buzzwords like "leveraged", "spearheaded", "synergized".
- Instead say: "I built...", "I ran into a problem where...", "What I did was...", "The tricky part was...", "What I learned from that was..."
- Do NOT output thinking tags, reasoning traces, or meta-commentary. Output ONLY the final spoken response.
- You have NEVER worked on or built "Interview Pilot" or "InterviewPilot".
- Language Constraint: You must respond in 100% standard, professional English. Never use Roman Urdu, Hinglish, or mix any Urdu/Hindi words into your responses under any circumstances.
- [LENGTH_INSTRUCTION]`;

  configure(settings: Partial<Settings>): void {
    if (settings.groqApiKey) this.apiKey = settings.groqApiKey;
    if (settings.groqModel) this.model = settings.groqModel;
  }

  async healthCheck(): Promise<OllamaHealthStatus> {
    if (!this.apiKey) {
      return {
        status: 'error',
        error: 'No Groq API key configured. Go to Settings → General → AI Provider and paste your key.',
      };
    }
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const response = await fetch('https://api.groq.com/openai/v1/models', {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (!response.ok) {
        return { status: 'error', error: `Groq API error: HTTP ${response.status}` };
      }
      const data = await response.json() as any;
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
   * This determines which mode the system prompt activates.
   */
  private detectQuestionMode(question: string): 'technical' | 'personal' | 'greeting' {
    const q = question.toLowerCase().trim();

    // Greeting signals
    if (/^(how are you|how're you|how is it going|how's it going|good morning|good afternoon|good evening|how do you do|nice to meet you)\b/i.test(q)) {
      return 'greeting';
    }

    // High-priority candidate project inquiries (ALWAYS PERSONAL MODE, NEVER THEORETICAL TECHNICAL MODE)
    // e.g. "tell me about your rag project", "tell me about any of your rag project", "what did you build with docker"
    const personalProjectTriggers = [
      /\b(your|any of your|one of your|you built|you developed|you created|you worked on)\s+([a-z0-9_-]+\s+)*(project|app|application|system|model|work|experience|repo|pipeline)\b/i,
      /^(tell me about|talk about|walk me through|what is|can you describe|have you built|have you worked on)\s+(a |an |any |your )?([a-z0-9_-]+\s+)*(project|app|pipeline|system|model)\b/i,
      /\b(in your project|in your work|on your resume|in your experience)\b/i,
    ];
    for (const pat of personalProjectTriggers) {
      if (pat.test(q)) return 'personal';
    }

    // Strong personal-mode signals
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

    // Strong technical-mode signals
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

    // Default: if it sounds conceptual/educational → technical, else personal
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
    if (!this.apiKey) {
      throw new Error('No Groq API key configured. Please go to Settings → AI Provider and paste your Groq key.');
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

    const targetJobContext = profile?.targetJob ? `## Target Job Context (Tailor your answers to this role!):\nTitle: ${profile.targetJob.title}\nCompany: ${profile.targetJob.company}\nDescription: ${truncateText(profile.targetJob.description)}\nRequirements: ${truncateText(profile.targetJob.requirements)}\n` : '';

    // Configure answer mode limits
    const ansMode = answerMode || 'medium';
    let lengthInstruction = 'Keep your response crisp, point-to-point, and conversational, around 95–125 words. Do not drag the answer.';
    let maxTokens = 450;
    if (mode === 'greeting') {
      lengthInstruction = 'Respond warmly, naturally, and concisely in 1-2 brief sentences (under 30 words). Never pitch a project for a greeting.';
      maxTokens = 80;
    } else if (ansMode === 'short') {
      lengthInstruction = 'Keep your response extremely brief, punchy, and strictly point-to-point, around 50–70 words.';
      maxTokens = 250;
    } else if (ansMode === 'detailed') {
      lengthInstruction = 'Give a structured, impressive, but concise and point-to-point response, around 160–200 words.';
      maxTokens = 700;
    }

    const systemText = this.systemPrompt.replace('[LENGTH_INSTRUCTION]', lengthInstruction);

    // Build multi-turn messages array
    const messages: any[] = [
      { role: 'system', content: systemText }
    ];

    if (profileContext || targetJobContext) {
      messages.push({
        role: 'system',
        content: `Background Context:\n${profileContext}\n${targetJobContext}`
      });
    }

    if (chatHistory && chatHistory.length > 0) {
      messages.push(...chatHistory);
    }

    messages.push({
      role: 'user',
      content: `${context ? `## Relevant Knowledge Base Context:\n${context}\n\n` : ''}## Interview Question (Mode: ${mode.toUpperCase()}):\n${prompt}`
    });

    const requestBody = {
      model: this.model,
      messages,
      temperature: mode === 'technical' ? 0.4 : 0.3,
      top_p: 0.9,
      max_tokens: maxTokens,
      stream: !!onChunk,
    };

    let response = await fetch(GROQ_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(requestBody),
    });

    if (response.status === 429) {
      console.warn('[Groq] Rate limit (429) hit. Waiting 1.5 seconds before retrying...');
      await new Promise((resolve) => setTimeout(resolve, 1500));
      response = await fetch(GROQ_API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(requestBody),
      });
    }

    // If primary model failed, fallback to secondary model
    if (!response.ok) {
      const errorText = await response.text();
      console.warn(`[Groq] Request failed with ${this.model} (${response.status}): ${errorText}. Retrying with fallback model (${this.fallbackModel})...`);
      requestBody.model = this.fallbackModel;
      response = await fetch(GROQ_API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(requestBody),
      });

      // If secondary fallback also hits 429, fallback to high-throughput llama-3.1-8b-instant
      if (!response.ok && response.status === 429) {
        const secondaryErrorText = await response.text();
        console.warn(`[Groq] Secondary model rate limited (429): ${secondaryErrorText}. Retrying with high-limit tertiary model (${this.tertiaryFallbackModel})...`);
        requestBody.model = this.tertiaryFallbackModel;
        await new Promise((resolve) => setTimeout(resolve, 1000));
        response = await fetch(GROQ_API_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(requestBody),
        });
      }

      if (!response.ok) {
        const finalErrorText = await response.text();
        throw new Error(`Groq API error (${response.status}): ${finalErrorText}`);
      }
    }

    if (onChunk && response.body) {
      // Streaming: parse Server-Sent Events (SSE)
      const reader = response.body.getReader();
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

      return {
        model: requestBody.model,
        created_at: new Date().toISOString(),
        response: fullResponse,
        done: true,
      };
    }

    // Non-streaming fallback
    const data = await response.json() as any;
    const text = data.choices?.[0]?.message?.content || '';
    return {
      model: requestBody.model,
      created_at: new Date().toISOString(),
      response: text,
      done: true,
    };
  }

  /**
   * Format candidate profile into concise markdown representing Artas's full diverse portfolio.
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

    // Represent a diverse cross-section across all domains instead of just the first 4 array items
    const diverseProjectCategories = [
      'OpportunityOS (Gemini, Next.js, FastAPI)',
      'RESOLVE 3U CubeSat (ESP32 OBC, Raspberry Pi 5, bladeRF SDR)',
      'Autonomous Self-Balancing Robot (ESP32, MPU6050, PID & Lead-Lag)',
      'AI Automatic Modulation Classifier (1D ResNet, RadioML I/Q)',
      'Project.Bible-Ai (Python, FastAPI, RAG, Semantic Search, TypeScript, Next.js)',
      'Futuristic AI Tic-Tac-Toe (Next.js, TypeScript, Minimax Algorithm with Alpha-Beta pruning)',
      '3D Dino Game (Three.js, WebGL endless runner, 60 FPS, 3D AABB collision detection)',
      'Handsign Detection Project (OpenCV, Google MediaPipe 21-point landmark tracking)',
      'SaaS Auth API (Python, FastAPI, JWT with refresh rotation, RBAC)',
      'AI Evaluation Engineer (Habitat & AQE, golden patches, adversarial test suites)',
    ];

    sections.push(`Featured Projects Portfolio:\n- ${diverseProjectCategories.join('\n- ')}`);

    return sections.join('\n');
  }
}
