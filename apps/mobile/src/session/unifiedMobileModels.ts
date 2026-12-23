import { withEffectiveModelContextWindows } from '@cindy/model-providers/remote-models';
import { unifiedModelEntries, type UnifiedModelEntry } from '@cindy/model-providers/unified-selection';
import { isModelVisible } from '@cindy/model-providers/sections';
import type { AgentKind } from '@cindy/model-providers/types';
import type { ProviderView } from '@cindy/model-providers/registry';
import type { MobileModelMemoryAccessors } from './draftModelMemory';

export interface MobileModelConfiguration {
  providerId: string;
  modelId: string;
  agent: AgentKind;
  effort: string;
  fast: boolean | 'ultrafast';
}
export interface MobileModelFavorite extends MobileModelConfiguration { uid: string }
export interface MobileModelPreferences {
  favorites: MobileModelFavorite[];
  engines: Record<string, AgentKind>;
}
export const modelKey = (providerId: string, modelId: string) => JSON.stringify([providerId, modelId]);
export function matchesEntry(entry: UnifiedModelEntry, modelId: string) {
  return entry.modelId === modelId || Object.values(entry.capabilities).some(c => c?.wireModelId === modelId);
}
export function limitProviderEngines(
  provider: ProviderView,
  engines: readonly AgentKind[],
  runsElsewhere?: (providerId: string, modelId: string, agent: AgentKind) => boolean,
): ProviderView {
  const models: ProviderView['models'] = {};
  for (const agent of Object.keys(provider.models) as AgentKind[]) {
    const kept = engines.includes(agent)
      ? provider.models[agent]
      : provider.models[agent]?.filter((model) => runsElsewhere?.(provider.id, model.id, agent));
    if (kept?.length) models[agent] = kept;
  }
  return { ...provider, models };
}
export function mobileUnifiedEntries(
  providers: readonly ProviderView[],
  agents: readonly AgentKind[],
  visibility: Record<string, boolean> | undefined,
  existing: boolean,
  keepModel?: { providerId: string | null; modelId: string; agent: AgentKind },
  isVisibleOverride?: (providerId: string, model: { id: string; defaultEnabled?: boolean }, agent: AgentKind) => boolean | null,
) {
  return unifiedModelEntries({ providers: providers.map(withEffectiveModelContextWindows), agents, scope: existing ? 'session' : 'draft', keepModel,
    isVisible: (providerId, model, agent) => {
      const overridden = isVisibleOverride?.(providerId, model, agent);
      if (overridden !== null && overridden !== undefined) return overridden;
      return visibility === undefined || isModelVisible(visibility[`${agent}:${providerId}:${model.id}`], model.defaultEnabled);
    },
    includeHiddenProviders: true,
  });
}
export function listedMobileEntries(entries: readonly UnifiedModelEntry[], providers: readonly ProviderView[], current: {providerId: string | null; modelId: string} | null): UnifiedModelEntry[] {
  const hidden = new Set(providers.filter(provider => provider.hidden === true).map(provider => provider.id));
  if (hidden.size === 0) return [...entries];
  return entries.filter(entry => !hidden.has(entry.providerId)
    || (current !== null && current.providerId === entry.providerId && matchesEntry(entry, current.modelId)));
}
export function resolveMobileModelConfig(entry: UnifiedModelEntry, args: {
  live?: MobileModelConfiguration; pinned?: AgentKind; override?: AgentKind;
  memory?: MobileModelMemoryAccessors; favorite?: MobileModelFavorite;
  fastCapable(agent: AgentKind): boolean;
}): MobileModelConfiguration {
  const usable = (agent?: AgentKind) => agent && entry.candidates.includes(agent) ? agent : undefined;
  const pinned = entry.nativeAgent === null || entry.nativeAgent === args.pinned ? usable(args.pinned) : undefined;
  const agent = args.favorite ? usable(args.favorite.agent) ?? entry.recommended
    : usable(args.live?.agent) ?? usable(args.override) ?? pinned ?? entry.recommended;
  const cap = entry.capabilities[agent]!;
  const effort = args.favorite?.effort ?? args.live?.effort ?? args.memory?.getEffort(agent, entry.providerId, cap.wireModelId);
  const levels: readonly string[] = cap.efforts;
  const fast = args.favorite?.fast ?? args.live?.fast ?? args.memory?.getFast(agent, entry.providerId, cap.wireModelId) ?? false;
  return { providerId: entry.providerId, modelId: cap.wireModelId, agent,
    effort: effort && levels.includes(effort) ? effort : cap.defaultEffort ?? levels[0] ?? '',
    fast: cap.supportsFastMode && args.fastCapable(agent) &&
      (fast !== 'ultrafast' || cap.supportsUltrafastMode === true) ? fast : false,
  };
}
export function sameConfiguration(a: MobileModelConfiguration, b: MobileModelConfiguration) {
  return a.providerId === b.providerId && a.modelId === b.modelId && a.agent === b.agent && a.effort === b.effort && a.fast === b.fast;
}
export function addModelFavorite(prefs: MobileModelPreferences, value: MobileModelConfiguration, uid: string): MobileModelPreferences {
  if (prefs.favorites.some(item => sameConfiguration(item, value))) return prefs;
  return { ...prefs, favorites: [...prefs.favorites, { ...value, uid }] };
}
