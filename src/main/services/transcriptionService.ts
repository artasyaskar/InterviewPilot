/**
 * InterviewPilot — Transcription Service (Groq Cloud Whisper)
 *
 * Uses Groq's ultra-fast Whisper API for speech-to-text transcription.
 * This eliminates the Python/faster-whisper dependency entirely.
 *
 * Groq's whisper-large-v3-turbo processes audio in ~1 second,
 * compared to 30-60+ seconds for local CPU inference.
 *
 * Flow:
 * 1. Receive audio buffer from renderer (webm format via MediaRecorder)
 * 2. Send to Groq Whisper API as multipart form-data
 * 3. Return transcription result
 */

import type { TranscriptionResult, Settings } from '../../shared/types';

const GROQ_WHISPER_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';

export class TranscriptionService {
  private groqApiKey = '';
  private whisperModel = 'whisper-large-v3-turbo';

  // Legacy fields kept for compatibility
  private pythonPath = 'python';

  /** Update configuration from saved settings */
  configure(settings: Partial<Settings>): void {
    if (settings.groqApiKey) this.groqApiKey = settings.groqApiKey;
    if (settings.pythonPath) this.pythonPath = settings.pythonPath;
    if (settings.whisperModel) {
      // Map old local model names to Groq model
      // Groq supports: whisper-large-v3, whisper-large-v3-turbo
      if (!settings.whisperModel.startsWith('whisper-')) {
        this.whisperModel = 'whisper-large-v3-turbo';
      } else {
        this.whisperModel = settings.whisperModel;
      }
    }
  }

  /**
   * Transcribe an audio buffer using Groq's Whisper API.
   *
   * @param audioBuffer  Raw audio data (webm format from MediaRecorder)
   * @returns            Transcription result with text, segments, and language
   */
  async transcribe(audioBuffer: Buffer): Promise<TranscriptionResult> {
    if (!this.groqApiKey) {
      throw new Error(
        'No Groq API key configured. Go to Settings → AI Provider and add your Groq API key. ' +
        'This is needed for both AI answers AND voice transcription.'
      );
    }

    try {
      console.log(`[Transcription] Sending ${audioBuffer.length} bytes to Groq Whisper API...`);
      const startTime = Date.now();

      // Build multipart form-data manually for Node.js fetch
      const boundary = `----formdata-${Date.now()}`;
      const filename = `audio_${Date.now()}.webm`;

      // Construct the multipart body
      const parts: Buffer[] = [];

      // File field
      parts.push(Buffer.from(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
        `Content-Type: audio/webm\r\n\r\n`
      ));
      parts.push(audioBuffer);
      parts.push(Buffer.from('\r\n'));

      // Model field
      parts.push(Buffer.from(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="model"\r\n\r\n` +
        `${this.whisperModel}\r\n`
      ));

      // Response format field
      parts.push(Buffer.from(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="response_format"\r\n\r\n` +
        `verbose_json\r\n`
      ));

      // Language hint (English)
      parts.push(Buffer.from(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="language"\r\n\r\n` +
        `en\r\n`
      ));

      // End boundary
      parts.push(Buffer.from(`--${boundary}--\r\n`));

      const body = Buffer.concat(parts);

      const response = await fetch(GROQ_WHISPER_URL, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${this.groqApiKey}`,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
        },
        body: body,
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Groq Whisper API error (${response.status}): ${errorText}`);
      }

      const data = await response.json() as any;
      const elapsed = Date.now() - startTime;
      console.log(`[Transcription] Groq Whisper completed in ${elapsed}ms: "${data.text?.slice(0, 80)}..."`);

      // Map Groq verbose_json response to our TranscriptionResult format
      const segments = (data.segments || []).map((seg: any) => ({
        text: (seg.text || '').trim(),
        start: seg.start || 0,
        end: seg.end || 0,
        confidence: seg.avg_logprob || 0,
      }));

      return {
        text: (data.text || '').trim(),
        segments,
        language: data.language || 'en',
      };
    } catch (error) {
      if (error instanceof Error) {
        throw error;
      }
      throw new Error(`Transcription failed: ${String(error)}`);
    }
  }
}
