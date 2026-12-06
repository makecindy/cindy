const STORAGE_PREFIX = 'acp-usage-v1:';

export interface UsagePluginEngine {
  providerId?: string;
  engineName?: string;
}

export function encodePluginUsageModel(model: string, engine: UsagePluginEngine): string {
  if (!engine.providerId && !model.startsWith(STORAGE_PREFIX)) return model;
  return STORAGE_PREFIX + JSON.stringify([model, engine.providerId ?? null, engine.engineName?.slice(0, 256) ?? null]);
}

export function decodePluginUsageModel(model: string): { model: string } & UsagePluginEngine {
  if (model.startsWith(STORAGE_PREFIX)) {
    try {
      const value: unknown = JSON.parse(model.slice(STORAGE_PREFIX.length));
      if (Array.isArray(value) && value.length === 3 && typeof value[0] === 'string'
        && (value[1] === null || typeof value[1] === 'string')
        && (value[2] === null || typeof value[2] === 'string')) {
        return { model: value[0], providerId: value[1] ?? undefined, engineName: value[2] ?? undefined };
      }
    } catch {
      // A historical model id may start with the same prefix.
    }
  }
  return { model };
}

export function usageEngineKey(agentKind: string, providerId?: string): string {
  return agentKind === 'acp' && providerId ? JSON.stringify([agentKind, providerId]) : agentKind;
}
