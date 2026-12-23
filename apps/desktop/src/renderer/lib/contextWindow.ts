import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import { modelCatalogKey } from '../../shared/controlledModelCatalog';

export const DEFAULT_CONTEXT_WINDOW = 200_000;
export const ANTIGRAVITY_NEON_AUTO_COMPACT_ESTIMATE = 524_288;
const ESTIMATED_WINDOW_GAP_RATIO = 1.25;
const OBSERVED_WINDOW_MAX_RATIO = 0.9;
const OBSERVED_MIN_TOKENS = 20_000;
const THRESHOLD_STALE_EXCEED_RATIO = 1.15;

export interface EffectiveCompactionThreshold {
  tokens: number;
  percentOfWindow: number;
  source: 'reported' | 'observed' | 'estimated';
}

export interface ObservedCompactionReading {
  tokens: number;
  contextWindow: number;
  model?: string;
}

function normalizeModelKey(model: string): string {
  return model.trim().toLowerCase().replace(/^google\//, '');
}

export function resolvePluginCompactionThreshold(input: {
  reportedOnly: boolean;
  providerId?: string | null;
  model: string;
  contextWindow: number;
  contextTokens: number;
  reportedThreshold?: number | null;
  observedThreshold?: ObservedCompactionReading | null;
}): EffectiveCompactionThreshold | null {
  const {
    reportedOnly,
    providerId,
    model,
    contextWindow,
    contextTokens,
    reportedThreshold,
    observedThreshold,
  } = input;
  if (!reportedOnly || !Number.isFinite(contextWindow) || contextWindow <= 0) return null;
  const used = Number.isFinite(contextTokens) && contextTokens > 0 ? contextTokens : 0;
  const make = (tokens: number, source: EffectiveCompactionThreshold['source']): EffectiveCompactionThreshold => ({
    tokens: Math.floor(tokens),
    percentOfWindow: Math.min(99, Math.max(1, Math.round((tokens / contextWindow) * 100))),
    source,
  });

  if (
    typeof reportedThreshold === 'number'
    && Number.isSafeInteger(reportedThreshold)
    && reportedThreshold > 0
    && reportedThreshold < contextWindow
  ) {
    return make(reportedThreshold, 'reported');
  }

  const normalizedModel = normalizeModelKey(model);
  const observedModelMatches = !observedThreshold?.model
    || !normalizedModel
    || normalizeModelKey(observedThreshold.model) === normalizedModel;
  if (
    observedThreshold
    && observedModelMatches
    && Number.isFinite(observedThreshold.tokens)
    && observedThreshold.contextWindow === contextWindow
    && observedThreshold.tokens >= OBSERVED_MIN_TOKENS
    && observedThreshold.tokens < contextWindow * OBSERVED_WINDOW_MAX_RATIO
    && used <= observedThreshold.tokens * THRESHOLD_STALE_EXCEED_RATIO
  ) {
    return make(observedThreshold.tokens, 'observed');
  }

  if (
    isAntigravityProviderId(providerId)
    && normalizedModel === 'gemini-4-neon'
    && contextWindow > ANTIGRAVITY_NEON_AUTO_COMPACT_ESTIMATE * ESTIMATED_WINDOW_GAP_RATIO
    && used <= ANTIGRAVITY_NEON_AUTO_COMPACT_ESTIMATE * THRESHOLD_STALE_EXCEED_RATIO
  ) {
    return make(ANTIGRAVITY_NEON_AUTO_COMPACT_ESTIMATE, 'estimated');
  }

  return null;
}

export type ContextRingStatusKey =
  | 'unknown'
  | 'available'
  | 'elevated'
  | 'nearLimit'
  | 'nearCompaction'
  | 'imminentCompaction';

export function computeContextRingMetrics(input: {
  hasUsage: boolean;
  usedTokens: number;
  contextWindow: number;
  compactionThreshold: EffectiveCompactionThreshold | null;
}): {
  pct: number;
  warningPct: number;
  fillColor: string;
  statusKey: ContextRingStatusKey;
} {
  const { hasUsage, usedTokens, contextWindow, compactionThreshold } = input;
  const pct = hasUsage
    ? Math.min(Math.max(Math.round((usedTokens / contextWindow) * 100), 0), 100)
    : 0;
  const thresholdPct = hasUsage && compactionThreshold && compactionThreshold.tokens > 0
    ? Math.min(Math.max(Math.round((usedTokens / compactionThreshold.tokens) * 100), 0), 100)
    : null;
  const warningPct = thresholdPct !== null ? Math.max(pct, thresholdPct) : pct;
  const fillColor = warningPct > 90
    ? 'var(--error-flat)'
    : warningPct > 70
      ? 'var(--warning-fg)'
      : 'var(--msg-tool-card-chevron)';

  if (!hasUsage) {
    return { pct, warningPct, fillColor, statusKey: 'unknown' };
  }
  const triggeredByThreshold = thresholdPct !== null && thresholdPct > 70 && pct <= 70;
  if (triggeredByThreshold) {
    return {
      pct,
      warningPct,
      fillColor,
      statusKey: thresholdPct > 90 ? 'imminentCompaction' : 'nearCompaction',
    };
  }
  return {
    pct,
    warningPct,
    fillColor,
    statusKey: pct > 90 ? 'nearLimit' : pct > 70 ? 'elevated' : 'available',
  };
}

export function resolveContextWindowCatalogRoute(input: {
  taskDeviceId?: string;
  agentDeviceId?: string | null;
  remoteHostId?: string | null;
  controlledAgentLocation: boolean;
  catalogHostDeviceId?: string;
}) {
  const executor = input.agentDeviceId;
  if (input.remoteHostId || !executor || executor === input.taskDeviceId) {
    return { agentDeviceId: undefined, catalogDeviceId: input.taskDeviceId };
  }
  return {
    agentDeviceId: executor,
    catalogDeviceId: input.taskDeviceId && !input.controlledAgentLocation
      ? null
      : modelCatalogKey(executor, input.catalogHostDeviceId),
  };
}

interface ResolveDisplayContextWindowOptions {
  sdkContextWindow: number;
  modelContextWindow?: number;
  verifiedContextWindow?: number | null;
  nativeContextWindow?: number | null;
  nativeContextPending?: boolean;
  runtimeWindowAuthoritative?: boolean;
}

export function resolveDisplayContextWindow({
  sdkContextWindow,
  modelContextWindow,
  verifiedContextWindow,
  runtimeWindowAuthoritative = false,
  nativeContextWindow,
  nativeContextPending = false,
}: ResolveDisplayContextWindowOptions): number {
  if (runtimeWindowAuthoritative) {
    if (nativeContextPending) return 0;
    return Number.isFinite(nativeContextWindow) && (nativeContextWindow ?? 0) > 0
      ? Math.floor(nativeContextWindow!) : 0;
  }
  if (Number.isFinite(sdkContextWindow) && sdkContextWindow > 0) {
    return Math.floor(sdkContextWindow);
  }
  for (const fallback of [verifiedContextWindow, modelContextWindow]) {
    if (Number.isFinite(fallback) && (fallback ?? 0) > 0) return Math.floor(fallback!);
  }
  return DEFAULT_CONTEXT_WINDOW;
}
