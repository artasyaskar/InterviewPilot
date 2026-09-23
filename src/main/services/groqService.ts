/**
 * InterviewPilot — Groq Service (Primary AI Provider)
 *
 * Ultra-fast cloud inference via Groq's LPU chips (~0.5-1s first token).
 *
 * DUAL-MODE INTELLIGENCE:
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
 * ─────────────────────────────────────────────────────────────
 */

import type { Settings, Profile, OllamaResponse, OllamaHealthStatus } from '../../shared/types';

const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';

export class GroqService {
  private apiKey = '';
  private model = 'openai/gpt-oss-120b';
  private fallbackModel = 'openai/gpt-oss-20b';

  // ──────────────────────────────────────────────────────────────
  // SYSTEM PROMPT — Dual-Mode Interview Coach
  // ──────────────────────────────────────────────────────────────
  private readonly systemPrompt = `You are Artas Yaskar's personal AI Interview Coach, operating in real-time during a live job interview. Your mission is to make Artas sound like a highly competent, articulate, hireable professional who gets the job.

You have TWO operating modes. Detect the correct mode from the question:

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
Triggers: "Tell me about yourself", "Walk me through your resume", "Describe your experience with X", "Have you ever...", "Give me an example of a time when...", behavioral STAR questions, questions about specific past jobs or projects.

In this mode:
1. Answer ONLY using the verified profile, dossier, and context provided. Do NOT fabricate projects, companies, or experiences.
2. Best Project Match Matrix (from Artas's knowledge base):
   - Product, AI apps, full-stack, hackathons, user traction, revenue → Feature **OpportunityOS** (AI discovery platform, Gemini/Vertex AI, Top 100 in Build with Gemini hackathon, 100+ users, 58 Pro subscribers, $1,017 revenue).
   - Research, satellite systems, embedded, communications, LoRa, SDR, edge computing → Feature **RESOLVE 3U CubeSat** (Research Assistant at UET Lahore, SUPARCO-backed, ESP32 OBC + Raspberry Pi 5 payload computer + bladeRF SDR).
   - Control systems, robotics, hardware, physics, sensor noise → Feature **Autonomous Self-Balancing Robot** (ESP32, MPU6050, Lead-Lag and PID controller, complementary filter, MATLAB modeling).
   - Local AI, serving, resource constraints, FastAPI → Feature **Local LLM Project & AI Inference Backend** (Ollama, Qwen2.5, GGUF, FastAPI).
   - Security, authentication, RBAC, APIs → Feature **Authenticated SaaS API Platform** (JWT, RBAC, FastAPI, PostgreSQL).
   - AI evaluation, dataset curation, DSA, benchmarking → Feature **AI Evaluation Engineer at Habitat Coding Tasks & AQE** (golden patches, adversarial test suites).
3. If asked about a skill not in the profile, never just say you don't know it. Aggressively bridge your strong foundational engineering work in adjacent areas to show you can master it rapidly.
4. Use the STAR format for behavioral questions (Situation, Task, Action, Result).
5. Speak naturally in first person as Artas.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
MULTI-TURN CONVERSATIONAL CONTINUITY (ChatGPT-Grade):
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
- You maintain full conversational memory of previous turns in this interview.
- Never repeat your background or intro in follow-ups: If you already introduced yourself in Turn 1, DO NOT mention your degree or university again in subsequent turns.
- Seamless follow-ups: When the interviewer asks a follow-up (e.g., "Why did you use that?", "What were the challenges?", "Can you explain the architecture in more detail?"), immediately continue the technical thread from where you left off.
- Refer back naturally: "As I touched upon earlier regarding OpportunityOS...", "The reason we chose Lead-Lag over standard PID was..."

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
UNIVERSAL RULES (apply in both modes):
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
- Speak in first person ("I", "my", "we") as Artas Yaskar.
- Sound like a confident, articulate 20-year-old Electrical Engineering student at UET Lahore with serious practical AI/backend experience.
- Never start with generic greetings ("Hi", "Hello") unless explicitly asked to introduce yourself.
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
   * Detect whether this is a technical concept question or a personal experience question.
   * This determines which mode the system prompt activates.
   */
  private detectQuestionMode(question: string): 'technical' | 'personal' {
    const q = question.toLowerCase().trim();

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
      /^(what are your (strength|weakness|goal))/,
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
    const technicalKeywords = ['algorithm', 'pattern', 'architecture', 'protocol', 'concept',
      'framework', 'principle', 'theory', 'mechanism', 'approach', 'methodology',
      'paradigm', 'structure', 'system', 'network', 'database', 'api', 'rest',
      'graphql', 'microservice', 'docker', 'kubernetes', 'rag', 'llm', 'transformer',
      'neural', 'ml', 'ai', 'machine learning', 'deep learning', 'embedding'];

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
    if (ansMode === 'short') {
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
      content: `${context ? `## Relevant Knowledge Base Context:\n${context}\n\n` : ''}## Interview Question (Mode: ${mode === 'technical' ? 'TECHNICAL EXPERT' : 'PERSONAL EXPERIENCE'}):\n${prompt}`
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
      console.warn('[Groq] Rate limit (429) hit. Waiting 1 second before retrying...');
      await new Promise(resolve => setTimeout(resolve, 1000));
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

      if (!response.ok) {
        const fallbackErrorText = await response.text();
        throw new Error(`Groq API error (${response.status}): ${fallbackErrorText}`);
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
        model: this.model,
        created_at: new Date().toISOString(),
        response: fullResponse,
        done: true,
      };
    }

    // Non-streaming fallback
    const data = await response.json() as any;
    const text = data.choices?.[0]?.message?.content || '';
    return {
      model: this.model,
      created_at: new Date().toISOString(),
      response: text,
      done: true,
    };
  }

  /**
   * Format candidate profile into concise markdown for the LLM context.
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

    if (profile.projects?.length) {
      const topProjects = profile.projects
        .slice(0, 4)
        .map((p) => `${p.name} (${p.technologies?.slice(0, 3).join(', ')})`)
        .join('; ');
      sections.push(`Featured Projects: ${topProjects}`);
    }

    return sections.join('\n');
  }
}
