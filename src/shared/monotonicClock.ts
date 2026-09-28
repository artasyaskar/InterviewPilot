/**
 * InterviewPilot — Process-Consistent Monotonic Clock
 *
 * Anchors `performance.now()` (immune to wall-clock NTP jumps, DST, or subprocess restarts)
 * to a session baseline so audio segments, ASR queues, turn timers, and ScreenContextEnvelopes
 * share a single strictly non-decreasing millisecond timeline.
 */

const SESSION_ORIGIN_EPOCH_MS = Date.now();
const SESSION_ORIGIN_PERF_MS = performance.now();

let lastEmittedMonoMs = 0;

/**
 * Returns monotonically non-decreasing milliseconds since session process start.
 */
export function monotonicNowMs(): number {
  const raw = Math.max(0, Math.round(performance.now() - SESSION_ORIGIN_PERF_MS));
  if (raw < lastEmittedMonoMs) {
    return lastEmittedMonoMs;
  }
  lastEmittedMonoMs = raw;
  return raw;
}

/**
 * Converts a monotonic timestamp back to approximate wall-clock epoch milliseconds.
 */
export function monoToEpochMs(monoMs: number): number {
  return SESSION_ORIGIN_EPOCH_MS + monoMs;
}

/**
 * Converts a Python or external subprocess monotonic timestamp to Node session monotonic ms
 * using an offset computed at subprocess handshake (`nodeMonoAtReady - subMonoAtReady`).
 */
export function alignSubprocessMonotonicMs(subMonoMs: number, offsetMs: number): number {
  const aligned = Math.round(subMonoMs + offsetMs);
  return Math.max(0, aligned);
}
