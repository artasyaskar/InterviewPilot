export interface FrameSpeechStats {
  rms: number;
  zcr: number;
  peak: number;
}

/**
 * Downsamples a mono Float32 buffer to `targetSampleRate` (default 16000 Hz)
 * using linear interpolation. Returns the input slice cleanly if rates match.
 */
export function downsampleFloat32(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate = 16000
): Float32Array {
  if (!input || input.length === 0) return new Float32Array(0);
  if (!inputSampleRate || inputSampleRate === targetSampleRate) {
    return input;
  }

  const ratio = inputSampleRate / targetSampleRate;
  const outputLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outputLen);
  const scale = input.length / outputLen;

  for (let i = 0; i < outputLen; i++) {
    const srcIdx = i * scale;
    const idx0 = Math.floor(srcIdx);
    const idx1 = Math.min(input.length - 1, idx0 + 1);
    const frac = srcIdx - idx0;
    out[i] = input[idx0] * (1 - frac) + input[idx1] * frac;
  }
  return out;
}

/**
 * Encodes mono 16kHz Float32 samples `[-1, 1]` into a standard 44-byte RIFF/WAVE PCM16 buffer.
 * Compatible with Node's `decodeWav16kToFloat32`, Groq Whisper, and local `faster-whisper`.
 */
export function encodePcm16Wav(samples16k: Float32Array, sampleRate = 16000): ArrayBuffer {
  const numSamples = samples16k.length;
  const dataBytes = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // AudioFormat = PCM (1)
  view.setUint16(22, 1, true); // NumChannels = 1 (mono)
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // ByteRate = SampleRate * 1 * 2
  view.setUint16(32, 2, true); // BlockAlign
  view.setUint16(34, 16, true); // BitsPerSample
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const clamped = Math.max(-1, Math.min(1, samples16k[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 32768 : clamped * 32767, true);
    offset += 2;
  }

  return buffer;
}

/**
 * Computes root-mean-square energy, zero-crossing rate (`0..1`), and peak magnitude for a PCM frame.
 */
export function computeFrameSpeechStats(samples: Float32Array): FrameSpeechStats {
  if (!samples || samples.length === 0) {
    return { rms: 0, zcr: 0, peak: 0 };
  }

  let sumSq = 0;
  let crossings = 0;
  let peak = 0;
  let prev = samples[0];

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const abs = s < 0 ? -s : s;
    if (abs > peak) peak = abs;
    sumSq += s * s;
    if (i > 0 && ((prev >= 0 && s < 0) || (prev < 0 && s >= 0))) {
      crossings++;
    }
    prev = s;
  }

  const rms = Math.sqrt(sumSq / samples.length);
  const zcr = samples.length > 1 ? crossings / (samples.length - 1) : 0;
  return { rms, zcr, peak };
}

/**
 * Filters out low-frequency DC thumps (`zcr < 0.01`) and pure broadband hiss (`zcr > 0.45`)
 * so only human-speech-band frames trigger the recorder gate.
 */
export function isSpeechFrame(stats: FrameSpeechStats, threshold: number): boolean {
  return stats.rms >= threshold && stats.zcr >= 0.01 && stats.zcr <= 0.45;
}

/**
 * Drops short desk clicks, rustles, and quiet fan murmur locally before uploading to ASR.
 */
export function shouldUploadSegment(params: {
  durationMs: number;
  voicedFrameCount: number;
  peakRms: number;
  noiseFloor: number;
}): boolean {
  const minPeak = Math.max(0.028, (params.noiseFloor || 0) * 2.8);
  return (
    params.durationMs >= 360 &&
    params.voicedFrameCount >= 3 &&
    params.peakRms >= minPeak
  );
}
