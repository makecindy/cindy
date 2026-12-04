import type { CollectionOverrides, EffectiveCollectionPolicy } from './types.js';
import type { PerformanceCapabilityId } from '../performanceObservation.js';
import { performanceCatalog } from './generated/catalog.js';

/** Pure internal overrides. No environment reads, timers, random sampling or persistence. */
export function resolveCollectionPolicy(options: {
  defaultEnabled: boolean;
  host?: CollectionOverrides;
  environment?: Readonly<Record<string, string | undefined>>;
  knownModules?: readonly string[];
}): EffectiveCollectionPolicy {
  const env = options.environment ?? {};
  let invalidOverrides = 0;
  const capabilities: Partial<Record<PerformanceCapabilityId, boolean>> = {};
  const modules: Record<string, boolean> = {};
  const knownModules = new Set(options.knownModules ?? performanceCatalog.map(point => point.module));
  let enabled = env.CINDY_PERFORMANCE_COLLECTION === '1' ? true : options.defaultEnabled;
  const merge = (input: unknown) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) { invalidOverrides++; return; }
    const value = input as CollectionOverrides;
    invalidOverrides += Object.keys(value).filter(key => !['enabled', 'capabilities', 'modules'].includes(key)).length;
    if (value.enabled !== undefined) {
      if (typeof value.enabled === 'boolean') enabled = value.enabled; else invalidOverrides++;
    }
    for (const [group, target] of [['capabilities', capabilities], ['modules', modules]] as const) {
      const map = value[group];
      if (map === undefined) continue;
      if (!map || typeof map !== 'object' || Array.isArray(map)) { invalidOverrides++; continue; }
      for (const [key, entry] of Object.entries(map)) {
        if (typeof entry !== 'boolean' || !(group === 'capabilities' ? /^D(0[1-9]|1[0-5])$/ : /^[a-z][a-z0-9.-]{0,63}$/).test(key) || (group === 'modules' && !knownModules.has(key))) { invalidOverrides++; continue; }
        (target as Record<string, boolean>)[key] = entry;
      }
    }
  };
  if (options.host) merge(options.host);
  if (env.CINDY_PERFORMANCE_CONFIG) {
    if (env.CINDY_PERFORMANCE_CONFIG.length > 16384) invalidOverrides++;
    else try { merge(JSON.parse(env.CINDY_PERFORMANCE_CONFIG)); } catch { invalidOverrides++; }
  }
  const legacy = env.CINDY_PERFORMANCE_COLLECTION;
  if (legacy !== undefined && legacy !== '0' && legacy !== '1') invalidOverrides++;
  const absoluteOff = legacy === '0';
  return Object.freeze({ schemaVersion: 'collection-policy-v1', enabled: !absoluteOff && enabled, absoluteOff,
    capabilities: Object.freeze(capabilities), modules: Object.freeze(modules), invalidOverrides });
}

export function collectionEnabled(policy: EffectiveCollectionPolicy, point: {
  capability: PerformanceCapabilityId; module: string; essential?: boolean;
}): boolean {
  return policy.enabled && (point.essential === true ||
    (policy.capabilities[point.capability] !== false && policy.modules[point.module] !== false));
}
