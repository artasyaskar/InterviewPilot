/**
 * InterviewPilot — Screen-Aware Code Solver Service
 *
 * Consumes a verified `ScreenContextEnvelope` (VS Code editor text > Spatial WinRT OCR >
 * optional Vision crop) and streams optimal, signature-matched solutions without running
 * slow Tesseract.js CPU spikes. Falls back to Tesseract only when no ScreenContext exists.
 */

import Tesseract from 'tesseract.js';
import type { Settings, CodingSolution, ScreenContextEnvelope } from '../../shared/types';
import { groqKeyManager } from './groqKeyManager';
import { sanitizeSecrets } from './securityUtils';

const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';

export class CodeSolverService {
  private groqApiKey = '';
  private textModel = 'openai/gpt-oss-120b';

  configure(settings: Partial<Settings>): void {
    if (settings.groqApiKey && !settings.groqApiKey.includes('••••')) {
      this.groqApiKey = settings.groqApiKey;
      groqKeyManager.reloadKeys(settings.groqApiKey);
    }
    if (settings.groqModel) this.textModel = settings.groqModel;
  }

  /**
   * Primary solver consuming provenance-tagged ScreenContextEnvelope.
   */
  async solveFromEnvelope(
    envelope: ScreenContextEnvelope,
    targetLanguage = 'python',
    customInstruction?: string,
    onChunk?: (chunk: string) => void
  ): Promise<CodingSolution> {
    const { contextBlock, sourceLabel } = this.formatEnvelopeForSolver(envelope);
    const solution = await this.queryCodeModel(
      contextBlock,
      targetLanguage,
      customInstruction,
      onChunk
    );

    return {
      ...solution,
      screenSeqUsed: envelope.sequence_id,
      screenCapturedAt: envelope.captured_at,
      screenshotId: envelope.screenshot.screenshot_id,
      screenSource: sourceLabel,
    };
  }

  /**
   * Backward-compatible screenshot solver (Tesseract fallback if envelope unavailable).
   */
  async solveFromImage(
    imageBase64: string,
    targetLanguage = 'python',
    onChunk?: (chunk: string) => void
  ): Promise<CodingSolution> {
    const cleanBase64 = imageBase64.replace(/^data:image\/[a-z]+;base64,/, '');
    const imageBuffer = Buffer.from(cleanBase64, 'base64');
    let extractedText = '';
    try {
      const ocrResult = await Tesseract.recognize(imageBuffer, 'eng');
      extractedText = (ocrResult.data?.text || '').trim();
    } catch (ocrErr) {
      console.warn('[CodeSolver] Tesseract fallback warning:', ocrErr);
    }
    return this.queryCodeModel(
      `[FALLBACK OCR TEXT]\n${extractedText || 'No readable text extracted.'}`,
      targetLanguage,
      undefined,
      onChunk
    );
  }

  formatEnvelopeForSolver(envelope: ScreenContextEnvelope): {
    contextBlock: string;
    sourceLabel: string;
  } {
    const parts: string[] = [];
    const sources: string[] = [];

    parts.push(
      `Active Window: ${envelope.active_window.title} (${envelope.active_window.process_name}) | Screen Seq #${envelope.sequence_id} | Captured: ${envelope.captured_at}`
    );

    if (envelope.editor_context) {
      sources.push('vscode_api');
      const ed = envelope.editor_context;
      parts.push(
        `--- VERIFIED EDITOR CONTEXT (VS Code API: ${ed.file_name}, lang=${ed.language_id}, cursorLine=${ed.cursor_line}) ---\n${ed.full_text.slice(
          0,
          4500
        )}`
      );
      if (ed.diagnostics?.length) {
        parts.push(
          `--- EDITOR DIAGNOSTICS ---\n${ed.diagnostics
            .map((d) => `Line ${d.line} [${d.severity}]: ${d.message}`)
            .join('\n')}`
        );
      }
    }

    if (envelope.detected_regions?.length) {
      sources.push('winrt_ocr');
      const regionTexts = envelope.detected_regions
        .map(
          (r) =>
            `[Region ${r.region_id} | role=${r.role_hint} | source=${r.text_source}]\n${r.formatted_text}`
        )
        .join('\n\n');
      parts.push(`--- SPATIAL SCREEN REGIONS ---\n${regionTexts.slice(0, 4500)}`);
    }

    if (envelope.uia_text) {
      sources.push('ui_automation');
      parts.push(`--- UI AUTOMATION TEXT ---\n${envelope.uia_text.slice(0, 1200)}`);
    }

    if (envelope.warnings?.length) {
      parts.push(`--- EXTRACTION WARNINGS ---\n${envelope.warnings.join('; ')}`);
    }

    return {
      contextBlock: parts.join('\n\n'),
      sourceLabel: sources.join(' + ') || envelope.extraction_status,
    };
  }

  private async queryCodeModel(
    screenText: string,
    targetLanguage: string,
    customInstruction?: string,
    onChunk?: (chunk: string) => void
  ): Promise<CodingSolution> {
    if (!groqKeyManager.getActiveKey() && !this.groqApiKey) {
      throw new Error('No Groq API key configured.');
    }

    const promptText = `You are a Staff Software Engineer helping a candidate in a live technical interview.
Analyze ONLY the laptop screen context below. Notice Verified Editor Context (if present) is exact source code; Spatial Screen Regions come from OCR (do not confuse minor OCR artifacts with user bugs unless clearly visible). If the screen context is unclear or incomplete, explicitly state what is uncertain rather than guessing.

${screenText}

Target Language: ${targetLanguage.toUpperCase()}
${customInstruction ? `Specific Request: ${customInstruction}\n` : ''}
Respond strictly in this markdown structure:

# [Problem Title or Screen Topic]

## 🗣️ What To Say Out Loud (30-Second Interviewer Pitch)
[2-3 crisp conversational sentences explaining the approach and data structures before writing code.]

## ⏱️ Complexity
- **Time Complexity:** O(...) [brief reason]
- **Space Complexity:** O(...) [brief reason]

## 💻 Optimal Solution (${targetLanguage})
\`\`\`${targetLanguage.toLowerCase()}
// Clean, optimal, signature-matched code handling edge cases
\`\`\`

## 🔍 Key Walkthrough & Edge Cases
- **Key Insight:** [Core intuition]
- **Edge Cases Handled:** [Empty, single-element, bounds]
- **Dry Run:** [Brief walkthrough on visible example or error]`;

    const modelChain = [this.textModel, 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b'].filter(
      (v, i, a) => Boolean(v) && a.indexOf(v) === i
    );
    let modelIdx = 0;
    let response: Response | null = null;
    const maxAttempts = Math.max(3, groqKeyManager.getKeyCount() + modelChain.length);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const activeKey = groqKeyManager.getActiveKey() || this.groqApiKey;
      try {
        response = await fetch(GROQ_API_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${activeKey}`,
          },
          body: JSON.stringify({
            model: modelChain[modelIdx],
            messages: [{ role: 'user', content: promptText }],
            temperature: 0.2,
            max_tokens: 1800,
            stream: !!onChunk,
            ...(modelChain[modelIdx].startsWith('openai/gpt-oss-')
              ? { reasoning_effort: 'low' }
              : {}),
          }),
        });

        if (response.status === 429) {
          groqKeyManager.reportRateLimit(activeKey, 20);
          if (modelIdx + 1 < modelChain.length) modelIdx++;
          continue;
        }
        if (response.ok) break;
        if (modelIdx + 1 < modelChain.length) {
          modelIdx++;
          continue;
        }
      } catch {
        groqKeyManager.reportRateLimit(activeKey, 10);
      }
    }

    if (!response || !response.ok) {
      const errText = response ? await response.text() : 'Network failure';
      throw new Error(sanitizeSecrets(`Groq API error: ${errText}`));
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
          if (!trimmed || trimmed === 'data: [DONE]' || !trimmed.startsWith('data: ')) continue;
          try {
            const json = JSON.parse(trimmed.slice(6));
            const delta = json.choices?.[0]?.delta?.content;
            if (delta) {
              fullText += delta;
              onChunk(delta);
            }
          } catch {
            // partial SSE
          }
        }
      }
    } else {
      const data = (await response.json()) as any;
      fullText = data.choices?.[0]?.message?.content || '';
    }

    return this.parseMarkdownToSolution(fullText, targetLanguage);
  }

  private parseMarkdownToSolution(markdown: string, language: string): CodingSolution {
    let title = 'Screen Analysis & Solution';
    let pitch = '';
    let timeComplexity = 'See explanation';
    let spaceComplexity = 'See explanation';
    let code = '';

    const titleMatch = markdown.match(/^#\s+(.+)$/m);
    if (titleMatch) title = titleMatch[1].trim();

    const pitchMatch = markdown.match(/##\s+🗣️[^\n]*\n([\s\S]*?)(?=##|$)/);
    if (pitchMatch) pitch = pitchMatch[1].trim();

    const timeMatch = markdown.match(/Time Complexity:?\*?\*?\s*([^\n]+)/i);
    if (timeMatch) timeComplexity = timeMatch[1].trim();

    const spaceMatch = markdown.match(/Space Complexity:?\*?\*?\s*([^\n]+)/i);
    if (spaceMatch) spaceComplexity = spaceMatch[1].trim();

    const codeMatch = markdown.match(/```(?:[a-zA-Z0-9_-]+)?\s*([\s\S]*?)```/);
    code = codeMatch ? codeMatch[1].trim() : markdown;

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
      status: 'completed',
    };
  }
}
