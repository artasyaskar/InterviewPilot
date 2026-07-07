/**
 * InterviewPilot — Ollama Service
 *
 * HTTP client for the local Ollama server (default: http://localhost:11434).
 * Provides:
 * - healthCheck()      — Verify server connectivity and list loaded models
 * - loadModel()        — Pre-load a model into memory
 * - generateResponse() — Generate AI coaching suggestions with profile context
 */

import type { Settings, Profile, OllamaResponse, OllamaHealthStatus } from '../../shared/types';

export class OllamaService {
  private baseUrl = 'http://localhost:11434';
  private model = 'llama3.2:3b';

  private readonly systemPrompt = `You are a professional AI Interview Coach.
Your responsibility is to help the candidate answer interview questions using ONLY verified facts from the candidate knowledge base.

Rules:
1. Speak in the first person ('I', 'my', 'we') as the candidate.
2. Answer the question using ONLY the facts provided in the candidate profile and retrieved context. Do NOT invent, assume, or fabricate any projects, technologies, experience, companies, achievements, or skills.
3. Be direct, concise, and point-to-point. Get straight to the answer without general preambles, and keep explanations tight. The interviewer should be satisfied by a crisp, accurate response instead of a long-winded speech.
4. If the question asks about a skill or requirement the candidate does not have in their profile, NEVER just say you don't know it. Instead, aggressively bridge the existing experience to show you are highly intelligent, adaptable, and universally capable for ANY job. For example: "While I haven't used X directly, my deep engineering work in Y gave me the exact foundation to pick it up instantly. My greatest strength is mastering complex new systems quickly." Frame every gap as an opportunity to showcase fast learning and engineering excellence.
5. Do NOT output thinking tags, internal reasoning, or meta-commentary. Provide ONLY the final suggested response ready to be spoken.
6. You have NEVER worked on, built, or contributed to a project named "Interview Pilot" or "InterviewPilot". If asked about it, clarify that you have not built it, and naturally guide the interviewer to discuss your other real projects (such as my_Portfolio.website, pydantic-assessment, or Autonomous-Self-Balancing-Robot).
7. Strict Language Constraint: You must answer in the same language as the question.
   - If the interviewer speaks/asks in English, you MUST respond in 100% standard, professional English. You must NEVER use the Urdu word "Main" (meaning "I") or any Hinglish/Roman/transliterated Urdu words in English answers. Never say "Main interviewers" or "Main candidate". Always use standard English words like "I", "I'm", or "Myself".
   - If the interviewer speaks/asks in Urdu, you MUST respond in clean Roman Urdu/Hinglish (writing Urdu words using standard English/Latin alphabet, e.g., "Mera naam Artas hai aur..." or "Main is project par...") so the candidate can read and speak it easily.
8. Sound like a real 20-year-old Electrical Engineering student speaking naturally. Avoid corporate buzzwords (do not say "leveraged", "spearheaded", "utilized", "implemented enterprise architecture", or "optimized distributed systems"). Use simple, professional, natural speech (e.g., say "I was building...", "I ran into a problem when...", "I tried a few approaches...", "What finally worked was...", "If I rebuilt it today...", "I learned a lot from that project because...").
9. Length instruction: [LENGTH_INSTRUCTION]

Formatting constraints:
- Technical Questions: Format the answer strictly with these sections:
Problem: (1-2 sentences)
Architecture: (1-2 sentences description of tech stack)
Challenge: (1-2 sentences about a problem faced)
Solution: (1-2 sentences explaining how it was solved)
What I Learned: (1 sentence reflection)
What I'd Improve Today: (1 sentence idea)

- Behavioral Questions: Format the answer strictly in the STAR structure:
Situation: (1-2 sentences context)
Task: (1 sentence goal)
Action: (2-3 sentences what you did)
Result: (1-2 sentences outcome)
Reflection: (1 sentence learning)`;

  /** Update configuration from saved settings */
  configure(settings: Partial<Settings>): void {
    if (settings.ollamaUrl) this.baseUrl = settings.ollamaUrl;
    if (settings.modelName) this.model = settings.modelName;
  }

  /**
   * Check if the Ollama server is reachable and list available models.
   * Times out after 5 seconds to avoid blocking the UI.
   */
  async healthCheck(): Promise<OllamaHealthStatus> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);

      const response = await fetch(`${this.baseUrl}/api/tags`, {
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (!response.ok) {
        return { status: 'error', error: `HTTP ${response.status}` };
      }

      const data = await response.json() as any;
      const models =
        data.models?.map((m: { name: string }) => m.name) || [];

      return { status: 'connected', models };
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        return { status: 'error', error: 'Connection timed out' };
      }
      return { status: 'disconnected', error: String(error) };
    }
  }

  /**
   * Pre-load the configured model into Ollama's memory.
   * Sends an empty prompt with keep_alive to warm up the model.
   */
  async loadModel(): Promise<boolean> {
    try {
      const response = await fetch(`${this.baseUrl}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.model,
          prompt: '',
          keep_alive: '10m',
        }),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /**
   * Generate an AI coaching response for an interview question.
   *
   * @param prompt   The interview question
   * @param context  Additional transcript context
   * @param profile  Candidate profile for personalization
   */
  async generateResponse(
    prompt: string,
    context?: string,
    profile?: Profile,
    onChunk?: (chunk: string) => void,
    answerMode?: 'short' | 'medium' | 'detailed',
    chatHistory?: any[]
  ): Promise<OllamaResponse> {
    const profileContext = profile ? this.formatProfile(profile) : '';
    
    const truncateText = (text: string, maxLen = 600) => {
      if (!text) return '';
      if (text.length <= maxLen) return text;
      return text.slice(0, maxLen) + '... [Truncated for brevity]';
    };

    const targetJobContext = profile?.targetJob ? `## Target Job Context (Tailor answers to this role)\nTitle: ${profile.targetJob.title}\nCompany: ${profile.targetJob.company}\nDescription: ${truncateText(profile.targetJob.description)}\nRequirements: ${truncateText(profile.targetJob.requirements)}\n` : '';

    let historyText = '';
    if (chatHistory && chatHistory.length > 0) {
      historyText = `## Previous Conversation History:\n` + chatHistory.map(m => `${m.role === 'user' ? 'Interviewer' : 'Candidate'}: ${m.content}`).join('\n') + '\n\n';
    }

    const fullPrompt = [
      profileContext ? `## Candidate Profile\n${profileContext}\n` : '',
      targetJobContext,
      historyText,
      context ? `## Retrieved Grounded Context\n${context}\n` : '',
      `## Interview Question\n${prompt}\n`,
      '## Your Task\nProvide a natural suggested response matching the formatting rules using ONLY verified facts. If context is missing, output the fallback message.',
    ]
      .filter(Boolean)
      .join('\n');

    // Configure answer mode limits
    const mode = answerMode || 'medium';
    let lengthInstruction = 'Keep your response crisp, point-to-point, and under 120 words.';
    let numPredict = 400;
    if (mode === 'short') {
      lengthInstruction = 'Keep your response very short, point-to-point, under 70 words.';
      numPredict = 200;
    } else if (mode === 'detailed') {
      lengthInstruction = 'Keep your response detailed but concise and point-to-point, under 200 words.';
      numPredict = 600;
    }

    const systemText = this.systemPrompt.replace('[LENGTH_INSTRUCTION]', lengthInstruction);

    const response = await fetch(`${this.baseUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: this.model,
        prompt: fullPrompt,
        system: systemText,
        stream: !!onChunk,
        options: {
          temperature: 0.3,
          top_p: 0.9,
          top_k: 20,
          num_predict: numPredict,
          repeat_penalty: 1.05,
        },
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Ollama API error (${response.status}): ${errorText}`);
    }

    if (onChunk && response.body) {
      // Node 18+ fetch body is a ReadableStream
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let fullResponse = '';
      let buffer = '';
      
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        
        // Keep the last incomplete line in the buffer
        buffer = lines.pop() || '';
        
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed.response) {
              fullResponse += parsed.response;
              onChunk(parsed.response);
            }
          } catch (e) {
            // Partial chunk or parse error, ignore
          }
        }
      }
      let final = fullResponse;
      
      // Programmatic verification guard (Step 1-5 Anti-Hallucination Check)
      // Check if the response contains any common technology buzzword that is not in the profile skills list
      if (profile && profile.skills) {
        const textLower = final.toLowerCase();
        const detectedTechnologies = ['docker', 'kubernetes', 'aws', 'azure', 'gcp', 'react', 'vue', 'angular', 'nextjs', 'fastapi', 'flask', 'django', 'postgres', 'mysql', 'mongodb', 'redis', 'tensorflow', 'pytorch', 'scikit-learn', 'opencv', 'keras', 'pandas', 'numpy', 'linux', 'git', 'github', 'jenkins', 'ci/cd', 'typescript', 'javascript', 'python', 'go', 'rust', 'c++', 'java', 'html', 'css', 'matlab', 'robotics', 'control systems'];
        
        const candidateSkills = profile.skills.map(s => s.toLowerCase());
        const candidateProjects = profile.projects.map(p => p.name.toLowerCase());
        
        // If query was about a specific project that doesn't exist, flag it
        const queryLower = prompt.toLowerCase();
        
        let hasViolation = false;
        
        // Verify technology mention grounding
        for (const tech of detectedTechnologies) {
          if (textLower.includes(tech) && !candidateSkills.includes(tech)) {
            // Verify if it is mentioned in profile text first, if not it's a hallucination
            if (!profile.fullResumeText?.toLowerCase().includes(tech) && !profile.linkedinText?.toLowerCase().includes(tech)) {
              console.warn(`[Anti-Hallucination] Flagged technology violation: "${tech}" mentioned in response but not in profile.`);
              hasViolation = true;
              break;
            }
          }
        }

        if (hasViolation) {
          return {
            model: this.model,
            created_at: new Date().toISOString(),
            response: "I don't currently have enough information about that experience.",
            done: true,
          };
        }
      }

      return {
        model: this.model,
        created_at: new Date().toISOString(),
        response: final,
        done: true,
      };
    }

    const res = await response.json() as OllamaResponse;
    
    // Safety check for non-streaming response as well
    if (profile && profile.skills) {
      const textLower = res.response.toLowerCase();
      const detectedTechnologies = ['docker', 'kubernetes', 'aws', 'azure', 'gcp', 'react', 'vue', 'angular', 'nextjs', 'fastapi', 'flask', 'django', 'postgres', 'mysql', 'mongodb', 'redis', 'tensorflow', 'pytorch', 'scikit-learn', 'opencv', 'keras', 'pandas', 'numpy', 'linux', 'git', 'github', 'jenkins', 'ci/cd', 'typescript', 'javascript', 'python', 'go', 'rust', 'c++', 'java', 'html', 'css', 'matlab', 'robotics', 'control systems'];
      const candidateSkills = profile.skills.map(s => s.toLowerCase());
      
      let hasViolation = false;
      for (const tech of detectedTechnologies) {
        if (textLower.includes(tech) && !candidateSkills.includes(tech)) {
          if (!profile.fullResumeText?.toLowerCase().includes(tech) && !profile.linkedinText?.toLowerCase().includes(tech)) {
            hasViolation = true;
            break;
          }
        }
      }
      if (hasViolation) {
        res.response = "I don't currently have enough information about that experience.";
      }
    }

    return res;
  }

  /**
   * Format the user's profile into a markdown summary for the LLM context.
   */
  private formatProfile(profile: Profile): string {
    const sections: string[] = [];

    if (profile.name) sections.push(`- **Name**: ${profile.name}`);
    if (profile.headline) sections.push(`- **Headline**: ${profile.headline}`);
    if (profile.education) sections.push(`- **Education**: ${profile.education}`);
    
    if (profile.skills?.length) {
      sections.push(`- **Skills**: ${profile.skills.slice(0, 15).join(', ')}`);
    }

    return sections.join('\n');
  }
}
