/**
 * InterviewPilot — Code Solver Service
 *
 * Technical AI service designed for live technical coding interviews.
 * Analyzes desktop screenshots (LeetCode, HackerRank, CodeSignal, IDEs, browser tabs)
 * using local OCR + High-Power Groq LLM, and generates:
 * 1. Spoken Candidate Pitch (what to say out loud to the interviewer in 30 seconds)
 * 2. Time & Space Complexity analysis
 * 3. Optimal, production-grade clean code in the requested language
 * 4. Step-by-step test case walkthrough & edge case considerations
 */

import Tesseract from 'tesseract.js';
import type { Settings, CodingSolution } from '../../shared/types';

const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';

export class CodeSolverService {
  private groqApiKey = '';
  private textModel = 'llama-3.1-8b-instant';

  configure(settings: Partial<Settings>): void {
    if (settings.groqApiKey) this.groqApiKey = settings.groqApiKey;
    if (settings.groqModel) this.textModel = settings.groqModel;
  }

  /**
   * Solve a coding challenge from a screenshot image or text prompt.
   * Uses high-speed local OCR to extract text from the screen, then prompts Groq.
   *
   * @param imageBase64 Base64 data URL or raw base64 string of the screen
   * @param targetLanguage Target programming language (e.g. 'python', 'typescript', 'java', 'cpp')
   * @param onChunk Streaming callback for real-time code generation
   */
  async solveFromImage(
    imageBase64: string,
    targetLanguage = 'python',
    onChunk?: (chunk: string) => void
  ): Promise<CodingSolution> {
    if (!this.groqApiKey) {
      throw new Error(
        'No Groq API key configured. Please enter your Groq API key in Settings to use the Live Coding Solver.'
      );
    }

    try {
      // 1. Extract clean buffer from base64 data URL
      const cleanBase64 = imageBase64.replace(/^data:image\/[a-z]+;base64,/, '');
      const imageBuffer = Buffer.from(cleanBase64, 'base64');

      console.log(`[CodeSolver] Running high-speed OCR on screen capture (${(imageBuffer.length / 1024).toFixed(1)} KB)...`);
      const ocrStartTime = Date.now();
      
      let extractedText = '';
      try {
        const ocrResult = await Tesseract.recognize(imageBuffer, 'eng');
        extractedText = (ocrResult.data?.text || '').trim();
        console.log(`[CodeSolver] OCR completed in ${Date.now() - ocrStartTime}ms. Extracted ${extractedText.length} characters.`);
      } catch (ocrErr) {
        console.warn('[CodeSolver] OCR extraction warning:', ocrErr);
      }

      const promptText = `You are an elite Staff Software Engineer helping a candidate ace a live technical coding interview.
The following text was extracted directly from the candidate's screen showing a coding problem or algorithmic prompt:

-------------------- SCREEN OCR TEXT --------------------
${extractedText || 'No text could be extracted from the screenshot. Please write an optimal solution for the problem visible on screen.'}
---------------------------------------------------------

Target Language: ${targetLanguage.toUpperCase()}

Generate a structured response adhering strictly to the following markdown template:

# [Problem Title Here]

## 🗣️ What To Say Out Loud (30-Second Interviewer Pitch)
[2-3 concise, articulate conversational sentences explaining your chosen approach, why it is optimal, and what data structures you will use before writing code.]

## ⏱️ Complexity
- **Time Complexity:** O(...) [brief 1-line reason]
- **Space Complexity:** O(...) [brief 1-line reason]

## 💻 Optimal Solution (${targetLanguage})
\`\`\`${targetLanguage.toLowerCase()}
// Clean, optimal, self-documenting production code
// Include edge case handling (empty inputs, boundaries)
\`\`\`

## 🔍 Key Walkthrough & Edge Cases
- **Key Insight:** [Core algorithmic intuition]
- **Edge Cases Handled:** [e.g. single element, duplicates, negative numbers]
- **Dry Run:** [Walk through Example 1 step-by-step]

Language Constraint: Respond in 100% standard, professional English. Never use Roman Urdu or filler words.
Do not output any reasoning tags, <think> tokens, or preamble. Start directly with "# [Problem Title]".`;

      console.log(`[CodeSolver] Querying Groq model (${this.textModel}) with problem context...`);

      // 2. Call Groq with text model
      let activeModel = this.textModel || 'llama-3.1-8b-instant';
      let response = await fetch(GROQ_API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.groqApiKey}`,
        },
        body: JSON.stringify({
          model: activeModel,
          messages: [
            {
              role: 'user',
              content: promptText,
            },
          ],
          temperature: 0.2,
          max_tokens: 1500,
          stream: !!onChunk,
        }),
      });

      // Fallback model check if 404/decommissioned
      if (!response.ok && response.status === 400) {
        const errorJson = (await response.json().catch(() => ({}))) as any;
        if (errorJson.error?.code === 'model_decommissioned' || errorJson.error?.message?.includes('decommissioned')) {
          console.warn(`[CodeSolver] Model ${activeModel} decommissioned. Falling back to openai/gpt-oss-120b...`);
          activeModel = 'openai/gpt-oss-120b';
          response = await fetch(GROQ_API_URL, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${this.groqApiKey}`,
            },
            body: JSON.stringify({
              model: activeModel,
              messages: [{ role: 'user', content: promptText }],
              temperature: 0.2,
              max_tokens: 1500,
              stream: !!onChunk,
            }),
          });
        }
      }

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`[CodeSolver] Groq error (${response.status}):`, errorText);
        throw new Error(`Groq API error (${response.status}): ${errorText}`);
      }

      let fullText = '';

      if (onChunk && response.body) {
        const reader = response.body.getReader();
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
            if (!trimmed || trimmed === 'data: [DONE]') continue;
            if (!trimmed.startsWith('data: ')) continue;
            try {
              const json = JSON.parse(trimmed.slice(6));
              const delta = json.choices?.[0]?.delta?.content;
              if (delta) {
                fullText += delta;
                onChunk(delta);
              }
            } catch {
              // Ignore partial chunk
            }
          }
        }
      } else {
        const data = (await response.json()) as any;
        fullText = data.choices?.[0]?.message?.content || '';
      }

      return this.parseMarkdownToSolution(fullText, targetLanguage);
    } catch (err: any) {
      console.error('[CodeSolver] Solve failed:', err);
      return {
        id: `sol_${Date.now()}`,
        timestamp: new Date().toISOString(),
        problemTitle: 'Error Analyzing Screen',
        problemDescription: '',
        spokenPitch: 'I encountered an error analyzing the problem from screen. Please ensure your problem is clearly visible and try again.',
        language: targetLanguage,
        code: `// Error: ${err.message || String(err)}`,
        timeComplexity: 'N/A',
        spaceComplexity: 'N/A',
        status: 'error',
        error: err.message || String(err),
      };
    }
  }

  /**
   * Parse the structured markdown response into a typed CodingSolution object.
   */
  private parseMarkdownToSolution(markdown: string, language: string): CodingSolution {
    let title = 'Coding Challenge';
    let pitch = '';
    let timeComplexity = 'O(N)';
    let spaceComplexity = 'O(1)';
    let code = '';
    const explanations: string[] = [];

    // Extract title
    const titleMatch = markdown.match(/^#\s+(.+)$/m);
    if (titleMatch) {
      title = titleMatch[1].trim();
    }

    // Extract pitch
    const pitchMatch = markdown.match(/##\s+🗣️[^\n]*\n([\s\S]*?)(?=##|$)/);
    if (pitchMatch) {
      pitch = pitchMatch[1].trim();
    }

    // Extract complexity
    const timeMatch = markdown.match(/Time Complexity:?\*?\*?\s*([^\n]+)/i);
    if (timeMatch) timeComplexity = timeMatch[1].trim();

    const spaceMatch = markdown.match(/Space Complexity:?\*?\*?\s*([^\n]+)/i);
    if (spaceMatch) spaceComplexity = spaceMatch[1].trim();

    // Extract code block
    const codeMatch = markdown.match(/```(?:[a-zA-Z0-9_-]+)?\s*([\s\S]*?)```/);
    if (codeMatch) {
      code = codeMatch[1].trim();
    } else {
      code = markdown;
    }

    return {
      id: `sol_${Date.now()}`,
      timestamp: new Date().toISOString(),
      problemTitle: title,
      problemDescription: markdown,
      spokenPitch: pitch,
      language,
      code,
      timeComplexity,
      spaceComplexity,
      explanation: explanations,
      status: 'completed',
    };
  }
}
