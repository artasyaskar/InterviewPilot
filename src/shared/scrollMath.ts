export interface OffsetNodeLike {
  offsetTop?: number;
  offsetParent?: unknown;
}

export interface ScrollAnchorKeyParams {
  isGenerating: boolean;
  isSolvingCode: boolean;
  activeGenerationId: string | null;
  latestAssistantGenerationId?: string | null;
  latestAssistantId: string | null;
}

/**
 * Walks DOM `offsetParent` links in layout space so scroll offsets remain invariant
 * under CSS `transform: rotate(180deg)` where `getBoundingClientRect()` flips vertical signs.
 */
export function computeElementOffsetTopWithin(
  target: OffsetNodeLike | null | undefined,
  container: unknown
): number | null {
  if (!target || !container) return null;
  if (target === container) return 0;

  let current: OffsetNodeLike | null | undefined = target;
  let totalTop = 0;
  let hops = 0;

  while (current && current !== container && hops < 32) {
    totalTop += Number(current.offsetTop || 0);
    current = (current.offsetParent as OffsetNodeLike | null | undefined) || null;
    hops += 1;
  }

  return current === container ? totalTop : null;
}

/**
 * Computes a clamped container `scrollTop` that aligns the start of the latest response
 * near the top of the viewport with optional visual padding.
 */
export function computeResponseAnchorScrollTop(
  targetOffsetTop: number,
  containerScrollHeight: number,
  containerClientHeight: number,
  padding = 8
): number {
  const maxScroll = Math.max(0, Number(containerScrollHeight || 0) - Number(containerClientHeight || 0));
  return Math.max(0, Math.min(Number(targetOffsetTop || 0) - padding, maxScroll));
}

/**
 * Determines whether the user is currently viewing the latest answer or near the bottom,
 * preventing tall teleprompter spacers (e.g., `68dvh`) from falsely triggering `Read Latest`.
 */
export function isViewportNearLatestAnswer(params: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  latestAnswerOffsetTop: number | null;
  tolerance?: number;
}): boolean {
  const tolerance = params.tolerance ?? 120;
  const scrollTop = Number(params.scrollTop || 0);
  const scrollHeight = Number(params.scrollHeight || 0);
  const clientHeight = Number(params.clientHeight || 0);

  if (
    params.latestAnswerOffsetTop !== null &&
    Number.isFinite(params.latestAnswerOffsetTop) &&
    scrollTop >= params.latestAnswerOffsetTop - tolerance
  ) {
    return true;
  }

  return scrollHeight - scrollTop - clientHeight <= tolerance;
}

/**
 * Produces a stable anchor key per generation so consecutive answers or rapid barge-ins
 * always re-anchor cleanly while streaming chunks inside the same turn do not jitter.
 */
export function resolveScrollAnchorKey(params: ScrollAnchorKeyParams): string | null {
  if (params.isGenerating) {
    return params.activeGenerationId ? `gen:${params.activeGenerationId}` : 'stream_active';
  }
  if (params.isSolvingCode) {
    return 'coding_stream';
  }
  if (params.latestAssistantGenerationId) {
    return `gen:${params.latestAssistantGenerationId}`;
  }
  return params.latestAssistantId || null;
}
