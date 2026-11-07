/**
 * InterviewPilot — Session Telemetry & Acceptance Metrics Service
 *
 * Pure Node/TypeScript service (zero external telemetry deps, zero Electron coupling):
 * - Bounded rolling latency windows (default maxSamples=200) for O(1) memory across 60+ min sessions
 * - Tracks ASR Cloud, ASR Local, and LLM generation latency percentiles separately
 * - Tracks per-channel chunk success/failure/echo counts, speaker attribution counts, and turn lifecycle metrics
 * - Computes live acceptance gates aligned with InterviewPilot production criteria
 */

import type { SpeakerIdentity } from '../../shared/types';

export type TelemetryAudioChannel = 'interviewer_loopback' | 'microphone';

export interface LatencyDistribution {
  count: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface ChannelTelemetryStats {
  chunksReceived: number;
  chunksFailed: number;
  echoSuppressed: number;
}

export interface TelemetrySnapshot {
  startedAtIso: string;
  uptimeSec: number;
  memoryRssMb: number;
  latencies: {
    asrCloud: LatencyDistribution;
    asrLocal: LatencyDistribution;
    llmTotal: LatencyDistribution;
  };
  channels: {
    interviewer_loopback: ChannelTelemetryStats;
    microphone: ChannelTelemetryStats;
  };
  speakers: Record<SpeakerIdentity, number>;
  turns: {
    questionsFinalized: number;
    candidateAnswersFinalized: number;
    bargeIns: number;
    backchannelsIgnored: number;
  };
  acceptanceChecks: {
    asrP95Under3000ms: boolean;
    zeroFailedChunks: boolean;
  };
}

export interface TelemetryServiceOptions {
  maxSamples?: number;
}

function createEmptyChannelStats(): ChannelTelemetryStats {
  return {
    chunksReceived: 0,
    chunksFailed: 0,
    echoSuppressed: 0,
  };
}

function createEmptySpeakerCounts(): Record<SpeakerIdentity, number> {
  return {
    INTERVIEWER: 0,
    CANDIDATE: 0,
    SYSTEM_AUDIO: 0,
    UNCERTAIN: 0,
  };
}

function percentileNearestRank(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return Math.round(sorted[idx]);
}

function computeDistribution(samples: number[]): LatencyDistribution {
  if (samples.length === 0) {
    return { count: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < sorted.length; i++) {
    sum += sorted[i];
  }
  return {
    count: sorted.length,
    avgMs: Math.round(sum / sorted.length),
    p50Ms: percentileNearestRank(sorted, 50),
    p95Ms: percentileNearestRank(sorted, 95),
    maxMs: Math.round(sorted[sorted.length - 1]),
  };
}

export class TelemetryService {
  private readonly maxSamples: number;
  private startedAtMs = Date.now();
  private startedAtIso = new Date(this.startedAtMs).toISOString();

  private asrCloudSamples: number[] = [];
  private asrLocalSamples: number[] = [];
  private llmTotalSamples: number[] = [];

  private channels: Record<'interviewer_loopback' | 'microphone', ChannelTelemetryStats> = {
    interviewer_loopback: createEmptyChannelStats(),
    microphone: createEmptyChannelStats(),
  };

  private speakers: Record<SpeakerIdentity, number> = createEmptySpeakerCounts();

  private turns = {
    questionsFinalized: 0,
    candidateAnswersFinalized: 0,
    bargeIns: 0,
    backchannelsIgnored: 0,
  };

  constructor(options?: TelemetryServiceOptions) {
    this.maxSamples = Math.max(10, options?.maxSamples ?? 200);
  }

  private pushSample(target: number[], latencyMs: number): void {
    const clean = Number.isFinite(latencyMs) && latencyMs >= 0 ? latencyMs : 0;
    target.push(clean);
    if (target.length > this.maxSamples) {
      target.shift();
    }
  }

  /**
   * Records an ASR chunk completion/failure with separate latency tracking for cloud vs local engines.
   */
  recordAsr(
    source: 'cloud' | 'local',
    channel: TelemetryAudioChannel,
    latencyMs: number,
    ok: boolean
  ): void {
    const channelKey =
      channel === 'interviewer_loopback' ? 'interviewer_loopback' : 'microphone';
    this.channels[channelKey].chunksReceived += 1;
    if (!ok) {
      this.channels[channelKey].chunksFailed += 1;
      return;
    }
    if (source === 'local') {
      this.pushSample(this.asrLocalSamples, latencyMs);
    } else {
      this.pushSample(this.asrCloudSamples, latencyMs);
    }
  }

  /**
   * Records speaker attribution, echo suppression, and ignored backchannels for an ingested utterance.
   */
  recordDecision(
    channel: TelemetryAudioChannel,
    decision: {
      speaker: SpeakerIdentity;
      isAcousticEcho?: boolean;
      isBackchannel?: boolean;
    }
  ): void {
    const channelKey =
      channel === 'interviewer_loopback' ? 'interviewer_loopback' : 'microphone';
    if (decision.speaker in this.speakers) {
      this.speakers[decision.speaker] += 1;
    }
    if (decision.isAcousticEcho) {
      this.channels[channelKey].echoSuppressed += 1;
    }
    if (decision.isBackchannel) {
      this.turns.backchannelsIgnored += 1;
    }
  }

  /**
   * Records a finalized interviewer question (with optional barge-in flag) or candidate response turn.
   */
  recordTurnFinalized(kind: 'question' | 'candidate', isBargeIn = false): void {
    if (kind === 'question') {
      this.turns.questionsFinalized += 1;
      if (isBargeIn) {
        this.turns.bargeIns += 1;
      }
    } else {
      this.turns.candidateAnswersFinalized += 1;
    }
  }

  /**
   * Records total end-to-end LLM answer generation latency (cache hits or live generations).
   */
  recordLlmLatency(latencyMs: number): void {
    this.pushSample(this.llmTotalSamples, latencyMs);
  }

  /**
   * Resets all rolling latency buffers and counters to start a fresh measurement window.
   */
  reset(): void {
    this.startedAtMs = Date.now();
    this.startedAtIso = new Date(this.startedAtMs).toISOString();
    this.asrCloudSamples = [];
    this.asrLocalSamples = [];
    this.llmTotalSamples = [];
    this.channels = {
      interviewer_loopback: createEmptyChannelStats(),
      microphone: createEmptyChannelStats(),
    };
    this.speakers = createEmptySpeakerCounts();
    this.turns = {
      questionsFinalized: 0,
      candidateAnswersFinalized: 0,
      bargeIns: 0,
      backchannelsIgnored: 0,
    };
  }

  /**
   * Returns a consistent snapshot of all telemetry distributions, counters, and acceptance gates.
   */
  getSnapshot(): TelemetrySnapshot {
    const asrCloud = computeDistribution(this.asrCloudSamples);
    const asrLocal = computeDistribution(this.asrLocalSamples);
    const llmTotal = computeDistribution(this.llmTotalSamples);

    const asrP95Under3000ms =
      (asrCloud.count === 0 || asrCloud.p95Ms < 3000) &&
      (asrLocal.count === 0 || asrLocal.p95Ms < 3000);

    const zeroFailedChunks =
      this.channels.interviewer_loopback.chunksFailed === 0 &&
      this.channels.microphone.chunksFailed === 0;

    return {
      startedAtIso: this.startedAtIso,
      uptimeSec: Math.max(0, Math.round((Date.now() - this.startedAtMs) / 1000)),
      memoryRssMb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10,
      latencies: {
        asrCloud,
        asrLocal,
        llmTotal,
      },
      channels: {
        interviewer_loopback: { ...this.channels.interviewer_loopback },
        microphone: { ...this.channels.microphone },
      },
      speakers: { ...this.speakers },
      turns: { ...this.turns },
      acceptanceChecks: {
        asrP95Under3000ms,
        zeroFailedChunks,
      },
    };
  }
}
