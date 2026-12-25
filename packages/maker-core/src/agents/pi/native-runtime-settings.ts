export const PI_NATIVE_DEFAULT_RESERVE_TOKENS = 16_384;
export const PI_NATIVE_DEFAULT_KEEP_RECENT_TOKENS = 20_000;

export interface PiNativeCompactionValues {
  reserveTokens: number;
  keepRecentTokens: number;
}

export interface PiNativeRuntimeSettings {
  version: string;
  compaction: {
    reserveTokens?: number;
    keepRecentTokens?: number;
    modelOverrides?: Record<string, { reserveTokens?: number; keepRecentTokens?: number }>;
  };
}

export function parsePiNativeRuntimeSettings(value: unknown): PiNativeRuntimeSettings | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const state = value as Partial<PiNativeRuntimeSettings>;
  if (typeof state.version !== 'string' || !state.compaction || typeof state.compaction !== 'object' || Array.isArray(state.compaction)) return undefined;
  const valid = (tokens: unknown) => tokens === undefined ||
    (typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0);
  if (!valid(state.compaction.reserveTokens) || !valid(state.compaction.keepRecentTokens)) return undefined;
  const overrides = state.compaction.modelOverrides;
  if (overrides !== undefined && (!overrides || typeof overrides !== 'object' || Array.isArray(overrides))) return undefined;
  for (const entry of Object.values(overrides ?? {})) {
    if (!entry || typeof entry !== 'object' || !valid(entry.reserveTokens)
      || !valid((entry as { keepRecentTokens?: unknown }).keepRecentTokens)) return undefined;
  }
  return state as PiNativeRuntimeSettings;
}

export function resolvePiNativeCompaction(
  settings: PiNativeRuntimeSettings,
  provider: string,
  model: string,
): PiNativeCompactionValues {
  const major = /^(\d+)\./.exec(settings.version)?.[1];
  const override = major && Number(major) >= 1
    ? settings.compaction.modelOverrides?.[`${provider}/${model}`] : undefined;
  return {
    reserveTokens: override?.reserveTokens ?? settings.compaction.reserveTokens ?? PI_NATIVE_DEFAULT_RESERVE_TOKENS,
    keepRecentTokens: override?.keepRecentTokens ?? settings.compaction.keepRecentTokens ?? PI_NATIVE_DEFAULT_KEEP_RECENT_TOKENS,
  };
}

export function resolvePiNativeReserve(settings: PiNativeRuntimeSettings, provider: string, model: string): number {
  return resolvePiNativeCompaction(settings, provider, model).reserveTokens;
}
