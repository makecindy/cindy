import type { CacheUsageRateBasis } from './cacheUsageRate.js';

const STORAGE_PREFIX = 'acp-usage-v1:';

export interface UsagePluginEngine {
  providerId?: string;
  engineName?: string;
  cacheUsageUnavailable?: true;
  cacheRateBasis?: CacheUsageRateBasis;
}

export function encodePluginUsageModel(model: string, engine: UsagePluginEngine): string {
  if (!engine.providerId && !engine.cacheUsageUnavailable && !model.startsWith(STORAGE_PREFIX)) return model;
  return STORAGE_PREFIX + JSON.stringify([
    model, engine.providerId ?? null, engine.engineName?.slice(0, 256) ?? null,
    ...(engine.cacheUsageUnavailable ? [true] : []),
  ]);
}

export function decodePluginUsageModel(model: string): { model: string } & UsagePluginEngine {
  if (model.startsWith(STORAGE_PREFIX)) {
    try {
      const value: unknown = JSON.parse(model.slice(STORAGE_PREFIX.length));
      if (Array.isArray(value) && (value.length === 3 || (value.length === 4 && value[3] === true)) && typeof value[0] === 'string'
        && (value[1] === null || typeof value[1] === 'string')
        && (value[2] === null || typeof value[2] === 'string')) {
        return { model: value[0], providerId: value[1] ?? undefined, engineName: value[2] ?? undefined,
          ...(value[3] === true ? { cacheUsageUnavailable: true } : {}) };
      }
    } catch {
    }
  }
  return { model };
}

export function usageEngineKey(agentKind: string, providerId?: string): string {
  return agentKind === 'acp' && providerId ? JSON.stringify([agentKind, providerId]) : agentKind;
}
