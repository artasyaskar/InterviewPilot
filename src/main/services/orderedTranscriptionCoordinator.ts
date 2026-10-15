/**
 * InterviewPilot — Bounded Concurrent Ordered ASR Coordinator
 *
 * Eliminates BOTH head-of-line blocking AND out-of-order transcript race conditions:
 * - Captures chunks with capture-time monotonic sequence numbers per channel
 * - Runs up to `maxInFlight` concurrent ASR calls cleanly (default 3)
 * - Buffers completed transcripts in a per-channel reorder map and commits STRICTLY in ascending sequence order
 * - Explicitly marks & advances past failed, timed-out, or dropped chunks without deadlocking subsequent speech
 * - Enforces bounded `maxPending` queue backpressure (drops oldest unstarted item + records drop telemetry)
 */

import { monotonicNowMs } from '../../shared/monotonicClock';

export interface QueuedAudioChunk<TMeta = Record<string, any>> {
  seq?: number;
  channel: 'microphone' | 'interviewer_loopback';
  buffer: Buffer;
  monoStartMs: number;
  monoEndMs: number;
  capturedStartMs?: number;
  capturedEndMs?: number;
  rmsPeak?: number;
  deviceName?: string;
  endReason?: 'silence' | 'max_duration' | 'device_change' | 'shutdown';
  meta?: TMeta;
}

export interface OrderedCommitEntry<TResult, TMeta = Record<string, any>> {
  seq: number;
  status: 'ok' | 'failed' | 'timeout' | 'dropped' | 'gap_skipped';
  item: QueuedAudioChunk<TMeta>;
  result?: TResult;
  error?: string;
  latencyMs: number;
  enqueuedAtMonoMs: number;
  committedAtMonoMs: number;
}

export interface OrderedAsrMetrics {
  channel: 'microphone' | 'interviewer_loopback';
  nextAssignSeq: number;
  nextCommitSeq: number;
  inFlight: number;
  pending: number;
  reorderBuffered: number;
  committed: number;
  failed: number;
  timedOut: number;
  dropped: number;
  gapsSkipped: number;
}

export interface OrderedCoordinatorOptions<TResult, TMeta = Record<string, any>> {
  channel: 'microphone' | 'interviewer_loopback';
  maxInFlight?: number;
  maxPending?: number;
  maxReorderHoldMs?: number;
  transcribeFn: (item: QueuedAudioChunk<TMeta> & { seq: number }) => Promise<TResult>;
  onCommit: (entry: OrderedCommitEntry<TResult, TMeta>) => void | Promise<void>;
  onDrop?: (droppedItem: QueuedAudioChunk<TMeta> & { seq: number }) => void;
  onError?: (err: Error, seq: number) => void;
}

export class OrderedTranscriptionCoordinator<TResult, TMeta = Record<string, any>> {
  private readonly channel: 'microphone' | 'interviewer_loopback';
  private readonly maxInFlight: number;
  private readonly maxPending: number;
  private readonly maxReorderHoldMs: number;
  private readonly transcribeFn: (item: QueuedAudioChunk<TMeta> & { seq: number }) => Promise<TResult>;
  private readonly onCommit: (entry: OrderedCommitEntry<TResult, TMeta>) => void | Promise<void>;
  private readonly onDrop?: (droppedItem: QueuedAudioChunk<TMeta> & { seq: number }) => void;
  private readonly onError?: (err: Error, seq: number) => void;

  private nextAssignSeq = 1;
  private nextCommitSeq = 1;
  private inFlightCount = 0;
  private pendingQueue: Array<QueuedAudioChunk<TMeta> & { seq: number; enqueuedAtMonoMs: number }> = [];
  private settled = new Map<number, OrderedCommitEntry<TResult, TMeta>>();
  private gapTimer: NodeJS.Timeout | null = null;
  private committing = false;

  private committedCount = 0;
  private failedCount = 0;
  private timedOutCount = 0;
  private droppedCount = 0;
  private gapsSkippedCount = 0;
  private disposed = false;

  constructor(options: OrderedCoordinatorOptions<TResult, TMeta>) {
    this.channel = options.channel;
    this.maxInFlight = Math.max(1, options.maxInFlight ?? 3);
    this.maxPending = Math.max(1, options.maxPending ?? 8);
    this.maxReorderHoldMs = Math.max(500, options.maxReorderHoldMs ?? 15_000);
    this.transcribeFn = options.transcribeFn;
    this.onCommit = options.onCommit;
    this.onDrop = options.onDrop;
    this.onError = options.onError;
  }

  enqueue(chunk: QueuedAudioChunk<TMeta>): { seq: number; droppedOldestSeq?: number } {
    if (this.disposed) {
      return { seq: this.nextAssignSeq };
    }

    const assignedSeq =
      typeof chunk.seq === 'number' && Number.isFinite(chunk.seq) && chunk.seq >= this.nextAssignSeq
        ? chunk.seq
        : this.nextAssignSeq;
    this.nextAssignSeq = Math.max(this.nextAssignSeq + 1, assignedSeq + 1);

    const nowMono = monotonicNowMs();
    const item = {
      ...chunk,
      seq: assignedSeq,
      enqueuedAtMonoMs: nowMono,
    };

    let droppedOldestSeq: number | undefined;
    while (this.pendingQueue.length >= this.maxPending) {
      const oldest = this.pendingQueue.shift()!;
      this.droppedCount++;
      droppedOldestSeq = oldest.seq;
      console.warn(
        `[ASR:${this.channel}] Backpressure drop oldest queued seq=#${oldest.seq} (pending=${this.pendingQueue.length}/${this.maxPending}, totalDrops=${this.droppedCount})`
      );
      this.onDrop?.(oldest);
      this.settled.set(oldest.seq, {
        seq: oldest.seq,
        status: 'dropped',
        item: oldest,
        error: 'Dropped due to bounded ASR queue backpressure',
        latencyMs: Math.max(0, nowMono - oldest.enqueuedAtMonoMs),
        enqueuedAtMonoMs: oldest.enqueuedAtMonoMs,
        committedAtMonoMs: nowMono,
      });
    }

    this.pendingQueue.push(item);
    void this.drainInOrder();
    this.pump();

    return { seq: assignedSeq, droppedOldestSeq };
  }

  private pump(): void {
    if (this.disposed) return;
    while (this.inFlightCount < this.maxInFlight && this.pendingQueue.length > 0) {
      const next = this.pendingQueue.shift()!;
      this.inFlightCount++;
      const startMono = monotonicNowMs();

      void this.transcribeFn(next)
        .then((result) => {
          const doneMono = monotonicNowMs();
          this.settled.set(next.seq, {
            seq: next.seq,
            status: 'ok',
            item: next,
            result,
            latencyMs: Math.max(0, doneMono - startMono),
            enqueuedAtMonoMs: next.enqueuedAtMonoMs,
            committedAtMonoMs: doneMono,
          });
        })
        .catch((err: any) => {
          const doneMono = monotonicNowMs();
          const msg = err instanceof Error ? err.message : String(err);
          const isTimeout = err?.name === 'TimeoutError' || /timeout|timed out|aborted/i.test(msg);
          if (isTimeout) {
            this.timedOutCount++;
          } else {
            this.failedCount++;
          }
          this.onError?.(err instanceof Error ? err : new Error(msg), next.seq);
          this.settled.set(next.seq, {
            seq: next.seq,
            status: isTimeout ? 'timeout' : 'failed',
            item: next,
            error: msg,
            latencyMs: Math.max(0, doneMono - startMono),
            enqueuedAtMonoMs: next.enqueuedAtMonoMs,
            committedAtMonoMs: doneMono,
          });
        })
        .finally(() => {
          this.inFlightCount = Math.max(0, this.inFlightCount - 1);
          void this.drainInOrder();
          this.pump();
        });
    }
  }

  private scheduleGapTimeoutIfNeeded(): void {
    if (this.gapTimer) {
      clearTimeout(this.gapTimer);
      this.gapTimer = null;
    }
    if (this.disposed || this.settled.size === 0 || this.settled.has(this.nextCommitSeq)) {
      return;
    }
    this.gapTimer = setTimeout(() => {
      this.gapTimer = null;
      if (this.disposed || this.settled.has(this.nextCommitSeq)) return;
      const missingSeq = this.nextCommitSeq;
      // Only skip if a later sequence is actually waiting
      const hasLater = Array.from(this.settled.keys()).some((k) => k > missingSeq);
      if (hasLater) {
        this.gapsSkippedCount++;
        console.warn(
          `[ASR:${this.channel}] Missing/stalled seq=#${missingSeq} exceeded ${this.maxReorderHoldMs}ms; advancing queue explicitly (gapsSkipped=${this.gapsSkippedCount})`
        );
        this.nextCommitSeq++;
        void this.drainInOrder();
      }
    }, this.maxReorderHoldMs);
  }

  private async drainInOrder(): Promise<void> {
    if (this.committing || this.disposed) return;
    this.committing = true;
    try {
      while (this.settled.has(this.nextCommitSeq)) {
        const entry = this.settled.get(this.nextCommitSeq)!;
        this.settled.delete(this.nextCommitSeq);
        this.nextCommitSeq++;
        if (entry.status === 'ok') {
          this.committedCount++;
        }
        await this.onCommit(entry);
      }
      this.scheduleGapTimeoutIfNeeded();
    } finally {
      this.committing = false;
      if (this.settled.has(this.nextCommitSeq) && !this.disposed) {
        void this.drainInOrder();
      }
    }
  }

  /** Wait until all currently queued and in-flight work has settled and committed in order. */
  async flushIdle(): Promise<void> {
    while (
      !this.disposed &&
      (this.inFlightCount > 0 ||
        this.pendingQueue.length > 0 ||
        this.settled.size > 0 ||
        this.committing)
    ) {
      if (this.settled.has(this.nextCommitSeq) && !this.committing) {
        await this.drainInOrder();
      }
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  getMetrics(): OrderedAsrMetrics {
    return {
      channel: this.channel,
      nextAssignSeq: this.nextAssignSeq,
      nextCommitSeq: this.nextCommitSeq,
      inFlight: this.inFlightCount,
      pending: this.pendingQueue.length,
      reorderBuffered: this.settled.size,
      committed: this.committedCount,
      failed: this.failedCount,
      timedOut: this.timedOutCount,
      dropped: this.droppedCount,
      gapsSkipped: this.gapsSkippedCount,
    };
  }

  reset(): void {
    if (this.gapTimer) {
      clearTimeout(this.gapTimer);
      this.gapTimer = null;
    }
    this.pendingQueue = [];
    this.settled.clear();
    this.nextAssignSeq = 1;
    this.nextCommitSeq = 1;
    this.committedCount = 0;
    this.failedCount = 0;
    this.timedOutCount = 0;
    this.droppedCount = 0;
    this.gapsSkippedCount = 0;
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
  }
}
