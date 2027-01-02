import {
  agentDeviceFavoriteSource,
  isNonLocalModelFavoriteSource,
  MODEL_FAVORITE_TEXT_MAX_LENGTH,
  parseAgentDeviceFavoriteSource,
  parseProviderShareFavoriteSource,
  PLUGIN_ENGINE_FAVORITE_WIRE_AGENT,
} from '@cindy/device-link';
import { convergeFastMode, type FastMode } from '@cindy/maker-shared/agent-capabilities';
import type { ProviderView } from '@cindy/model-providers';

import {
  isHostModelXaiSubscription,
  isPluginEngineEffort,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
  resolveHostRoutedPluginProviderModel,
  supportsPluginEngineHostModel,
  type PluginEngineEffort,
} from '../../shared/pluginEngines';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare';
import type { ModelFavoriteConfig, ModelFavoriteItem } from '@/state/modelFavorites';
import {
  boundByokPluginEffort,
  isPluginEngineSelectable,
  isSamePluginEngineChoice,
  pluginEngineChoiceKey,
  pluginEngineModelRows,
  resolvePluginEngineEffort,
  type PluginEngineChoice,
  type PluginEngineModelRow,
  type PluginEngineSelection,
} from './pluginEngineSelection';

export interface ResolvedPluginEngineFavorite {
  favorite: ModelFavoriteItem;
  engine: PluginEngineChoice;
  row: PluginEngineModelRow;
  effort: PluginEngineEffort | null;
  fastMode?: FastMode;
}

export interface PluginEngineFavoriteEncodeOptions {
  homeDeviceId?: string | null;
  shareFavoriteKeys?: ReadonlyMap<string, { providerId: string; sourceKey: string }>;
  wireLimit?: boolean;
}

export interface PluginEngineFavoriteResolveOptions {
  speedConfigurable?: boolean | undefined;
  localOnly?: boolean;
  homeDeviceId?: string | null;
  sharedFavoriteSources?: ReadonlyMap<string, string>;
  providers?: readonly ProviderView[];
  running?: PluginEngineSelection | null;
  resolveAlias?: (
    providerId: string,
    modelId: string,
    deviceId?: string | null,
  ) => { providerId: string; modelId: string } | null;
}

export function pluginEngineModelFlashKey(
  engine: Pick<PluginEngineChoice, 'providerId' | 'deviceId'>,
  modelId: string,
): string {
  return `plugin-model::${pluginEngineChoiceKey(engine)}::${modelId}`;
}

export function pluginEngineFavoriteProviderId(
  engine: Pick<PluginEngineChoice, 'providerId' | 'deviceId'>,
  options?: PluginEngineFavoriteEncodeOptions,
): string | null {
  if (!pluginEngineKeyFromProviderId(engine.providerId)) return null;
  const homeDeviceId = options?.homeDeviceId ?? null;
  if (!engine.deviceId || (homeDeviceId && engine.deviceId === homeDeviceId)) {
    if (options?.wireLimit && engine.providerId.length > MODEL_FAVORITE_TEXT_MAX_LENGTH) return null;
    return engine.providerId;
  }
  if (isProviderShareAgentDeviceId(engine.deviceId)) {
    const share = options?.shareFavoriteKeys?.get(engine.deviceId);
    if (!share || share.providerId !== engine.providerId) return null;
    if (options?.wireLimit && share.sourceKey.length > MODEL_FAVORITE_TEXT_MAX_LENGTH) return null;
    return share.sourceKey;
  }
  try {
    return agentDeviceFavoriteSource({ deviceId: engine.deviceId, providerId: engine.providerId });
  } catch {
    return null;
  }
}

export function pluginEngineFavoriteConfig(
  engine: Pick<PluginEngineChoice, 'providerId' | 'deviceId'>,
  modelId: string,
  effort: PluginEngineEffort | null | undefined,
  options?: PluginEngineFavoriteEncodeOptions,
  fastMode?: FastMode,
): ModelFavoriteConfig | null {
  if (!modelId || (options?.wireLimit && modelId.length > MODEL_FAVORITE_TEXT_MAX_LENGTH)) return null;
  const providerId = pluginEngineFavoriteProviderId(engine, options);
  if (!providerId) return null;
  return {
    providerId,
    modelId,
    agent: PLUGIN_ENGINE_FAVORITE_WIRE_AGENT,
    ...(effort ? { effort } : {}),
    ...(fastMode ? { fast: fastMode } : {}),
  };
}

function unwrapPluginEngineTarget(
  storedProviderId: string,
  options?: PluginEngineFavoriteResolveOptions,
): { providerId: string; deviceId?: string } | null {
  const shareDeviceId = options?.sharedFavoriteSources?.get(storedProviderId);
  const share = shareDeviceId ? parseProviderShareFavoriteSource(storedProviderId) : null;
  if (share && shareDeviceId) {
    return pluginEngineKeyFromProviderId(share.providerId)
      ? { providerId: share.providerId, deviceId: shareDeviceId }
      : null;
  }
  if (parseProviderShareFavoriteSource(storedProviderId)) return null;
  const remote = parseAgentDeviceFavoriteSource(storedProviderId);
  if (remote) {
    if (isProviderShareAgentDeviceId(remote.deviceId)) return null;
    if (!pluginEngineKeyFromProviderId(remote.providerId)) return null;
    const homeDeviceId = options?.homeDeviceId ?? null;
    return homeDeviceId && remote.deviceId === homeDeviceId
      ? { providerId: remote.providerId }
      : { providerId: remote.providerId, deviceId: remote.deviceId };
  }
  if (isNonLocalModelFavoriteSource(storedProviderId)) return null;
  return pluginEngineKeyFromProviderId(storedProviderId) ? { providerId: storedProviderId } : null;
}

const hostProviderModelIdsCache = new WeakMap<ProviderView, ReadonlySet<string>>();

function hostProviderModelIds(provider: ProviderView): ReadonlySet<string> {
  const cached = hostProviderModelIdsCache.get(provider);
  if (cached) return cached;
  const knownModelIds = new Set<string>();
  for (const model of [...Object.values(provider.models).flat(), ...(provider.byokPluginModels ?? [])]) {
    knownModelIds.add(model.id);
    if (model.selectedInterface) knownModelIds.add(model.selectedInterface.wireModelId);
    for (const iface of model.availableInterfaces ?? []) knownModelIds.add(iface.wireModelId);
  }
  hostProviderModelIdsCache.set(provider, knownModelIds);
  return knownModelIds;
}

export function resolvePluginEngineFavorite(
  item: ModelFavoriteItem,
  engines: readonly PluginEngineChoice[],
  options?: PluginEngineFavoriteResolveOptions,
): ResolvedPluginEngineFavorite | null {
  const target = unwrapPluginEngineTarget(item.providerId, options);
  if (!target || (options?.localOnly && target.deviceId)) return null;
  const alias = options?.resolveAlias?.(target.providerId, item.modelId, target.deviceId);
  const candidates: Array<{ providerId: string; modelId: string; deviceId?: string }> = alias
    ? [{ providerId: alias.providerId, modelId: alias.modelId }, { ...target, modelId: item.modelId }]
    : [{ ...target, modelId: item.modelId }];
  for (const candidate of candidates) {
    const hostProviderId = pluginEngineHostProviderIdFromProviderId(candidate.providerId);
    const candidateKey = pluginEngineKeyFromProviderId(candidate.providerId);
    const engine = hostProviderId && candidateKey
      ? engines.find((entry) => entry.key === candidateKey && (entry.deviceId ?? null) === (candidate.deviceId ?? null))
      : engines.find((entry) => isSamePluginEngineChoice(entry, candidate));
    if (!engine || !isPluginEngineSelectable(engine)) continue;
    const purpose = isSamePluginEngineChoice(options?.running, engine) ? 'session' as const : 'new-task' as const;
    if (hostProviderId && candidate.modelId === PLUGIN_ENGINE_DEFAULT_MODEL) continue;
    if (hostProviderId) {
      const provider = options?.providers?.find((entry) => entry.id === hostProviderId);
      if (!supportsPluginEngineHostModel(
        engine,
        hostProviderId,
        candidate.modelId,
        (id) => isHostModelXaiSubscription(id, provider?.id === id ? provider : undefined),
      )) continue;
      if (!provider || !hostProviderModelIds(provider).has(candidate.modelId)) continue;
      if (hostProviderId.startsWith('byok-') && engine.boundByokModels === undefined) {
        const resolvedHostModel = resolveHostRoutedPluginProviderModel(engine, provider, candidate.modelId);
        if (!resolvedHostModel || resolvedHostModel.model?.upstreamAccess?.state === 'requires_application') continue;
      }
      const byokEffort = engine.boundByokModels !== undefined
        ? boundByokPluginEffort(engine, provider, candidate.modelId, item.effort)
        : null;
      const byokDefaultEffort = byokEffort?.defaultEffort ?? undefined;
      const row: PluginEngineModelRow = byokEffort
        ? { id: candidate.modelId, isDefault: false, efforts: byokEffort.efforts, ...(byokDefaultEffort ? { defaultEffort: byokDefaultEffort } : {}) }
        : { id: candidate.modelId, isDefault: false, efforts: [] };
      const effort = byokEffort?.effort ?? (isPluginEngineEffort(item.effort) ? item.effort : null);
      return { favorite: item, engine: { ...engine, providerId: candidate.providerId }, row, effort };
    }
    let row: PluginEngineModelRow | undefined;
    if (candidate.modelId === PLUGIN_ENGINE_DEFAULT_MODEL) {
      if (engine.defaultModelAllowed === false) continue;
      row = { id: PLUGIN_ENGINE_DEFAULT_MODEL, isDefault: true, efforts: [] };
    } else {
      const model = engine.models.find((entry) => entry.id === candidate.modelId);
      if (!model) continue;
      row = pluginEngineModelRows({ models: [model], defaultModelAllowed: false }, null, purpose)[0];
    }
    if (!row) continue;
    const effort = resolvePluginEngineEffort(engine, row.id, item.effort, purpose);
    const { speeds, ...speedless } = row;
    if (!speeds || !options?.speedConfigurable) return { favorite: item, engine, row: speedless, effort };
    return { favorite: item, engine, row, effort, fastMode: convergeFastMode(speeds, item.fast) };
  }
  return null;
}

export function matchesPluginEngineFavoriteQuery(
  resolved: ResolvedPluginEngineFavorite,
  query: string,
  defaultLabel: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const modelName = resolved.row.isDefault ? defaultLabel : resolved.row.name;
  return [
    resolved.engine.name,
    resolved.engine.deviceName,
    modelName,
    resolved.row.description,
    resolved.row.id,
  ].some((value) => value?.toLowerCase().includes(needle));
}

export function isPluginEngineFavoriteActive(
  resolved: ResolvedPluginEngineFavorite,
  active: PluginEngineSelection | null | undefined,
  running?: PluginEngineSelection | null,
): boolean {
  if (!active || !isSamePluginEngineChoice(active, resolved.engine) || active.modelId !== resolved.row.id) {
    return false;
  }
  if (resolved.row.speeds && convergeFastMode(resolved.row.speeds, active.fastMode) !== resolved.fastMode) return false;
  const purpose = isSamePluginEngineChoice(running, resolved.engine) ? 'session' as const : 'new-task' as const;
  const activeEffort = resolvePluginEngineEffort(resolved.engine, resolved.row.id, active.effort, purpose);
  const hostRoutedEffort = activeEffort === null
    && pluginEngineHostProviderIdFromProviderId(resolved.engine.providerId)
    ? (isPluginEngineEffort(active.effort) ? active.effort : resolved.row.defaultEffort ?? null)
    : null;
  return (hostRoutedEffort ?? activeEffort) === resolved.effort;
}
