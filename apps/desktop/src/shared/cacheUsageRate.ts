export interface CacheUsageRateBasis {
  read: number;
  prompt: number;
}

interface CacheUsageCounts {
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheCreateTokens?: number;
  cacheUsageUnavailable?: true;
  cacheRateBasis?: CacheUsageRateBasis;
}

export function cacheUsageRateBasis(counts: CacheUsageCounts): CacheUsageRateBasis {
  if (counts.cacheRateBasis) return counts.cacheRateBasis;
  if (counts.cacheUsageUnavailable) return { read: 0, prompt: 0 };
  const read = counts.cacheReadTokens ?? 0;
  return { read, prompt: read + (counts.inputTokens ?? 0) + (counts.cacheCreateTokens ?? 0) };
}

export function mergeCacheUsageRate(target: CacheUsageCounts, source: CacheUsageCounts): void {
  if (!source.cacheUsageUnavailable && !target.cacheUsageUnavailable) return;
  const current = cacheUsageRateBasis(target);
  const next = cacheUsageRateBasis(source);
  target.cacheRateBasis = { read: current.read + next.read, prompt: current.prompt + next.prompt };
  target.cacheUsageUnavailable = true;
}
