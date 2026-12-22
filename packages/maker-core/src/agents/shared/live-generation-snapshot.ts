import type { TokenSpeedSnapshot } from '@cindy/maker-shared/usage-format';
import type { UsageSnapshot } from '../../types/events.js';

export interface LiveGenerationTiming {
  tokenSpeed?: TokenSpeedSnapshot;
  outputTokens: number;
  durationMs: number;
  openStartedAt: number | null;
  reliable: boolean;
}

export function attachLiveGeneration(
  snapshot: UsageSnapshot,
  timing: LiveGenerationTiming,
): UsageSnapshot {
  const outputTokens =
    typeof timing.outputTokens === 'number' && Number.isFinite(timing.outputTokens)
      ? Math.max(0, timing.outputTokens)
      : 0;
  const next: UsageSnapshot = {
    ...snapshot,
    outputTokens,
    ...(timing.tokenSpeed ? { tokenSpeed: timing.tokenSpeed } : {}),
  };
  if (!timing.reliable) {
    return {
      ...next,
      generationReliable: false,
      generationActive: false,
    };
  }

  const generationDurationMs = timing.durationMs;
  const generationActive = timing.openStartedAt != null && Number.isFinite(timing.openStartedAt);

  return {
    ...next,
    generationReliable: true,
    generationActive,
    ...(Number.isFinite(generationDurationMs) && generationDurationMs > 0
      ? { generationDurationMs }
      : {}),
  };
}

export function sampleGenerationDuration(
  closedDurationMs: number,
  openStartedAt: number | null,
  now = Date.now(),
): number {
  return closedDurationMs + (openStartedAt === null ? 0 : Math.max(0, now - openStartedAt));
}
