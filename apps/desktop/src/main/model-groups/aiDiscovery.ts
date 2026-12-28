import { compactModelDisplayName, isModelSelectableForNewRoute, type AgentKind, type ProviderView } from '@cindy/model-providers';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
  resolveHostRoutedPluginProviderModel,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';
import { isPluginEngineModelRouteAvailable } from '../cindy-brain/ghostModelPicker.js';

import {
  expandMergedSources,
  modelGroupUniformEffort,
  type ModelGroupAgentKind,
  type ModelGroupCandidate,
  type ModelGroupRoute,
  type ModelGroupsConfig,
} from '../../shared/modelGroups.js';

export interface AiCustomRouteSummary {
  id: string;
  name: string;
  note?: string;
  models: string[];
  strategy: string;
  effort?: string;
  sources: number;
  available?: boolean;
}

export interface AiMergedProviderRouteSummary {
  id: string;
  name: string;
  parentName: string;
  strategy: string;
  sources: number;
}

export interface AiModelGroupSummary {
  id: string;
  name: string;
  kind?: 'custom' | 'merged_provider';
  note?: string;
  models?: string[];
  effort?: string;
  parentName?: string;
  strategy: string;
  sources: number;
  available?: boolean;
}

export interface AiModelGroupDiscoveryResult {
  customRoutes: AiCustomRouteSummary[];
  mergedProviderRoutes: AiMergedProviderRouteSummary[];
  modelGroups: AiModelGroupSummary[];
}

export interface AiModelGroupDiscoveryOptions {
  providers?: readonly ProviderView[];
  pluginEngines?: readonly PluginEngineView[];
  isCandidateAvailable?: (candidate: ModelGroupCandidate) => boolean | undefined;
}

const MAX_DISPLAY_MODELS = 8;

function toCatalogAgent(kind: Exclude<ModelGroupAgentKind, 'acp'>): AgentKind {
  return kind === 'cc' ? 'claude-code' : kind;
}

export function resolveModelLabel(
  candidate: ModelGroupCandidate,
  config: ModelGroupsConfig,
  options?: AiModelGroupDiscoveryOptions,
): string | null {
  if (candidate.merged) {
    const child = config.routes.find(
      (item) => item.parent?.id === candidate.merged!.id && (item.parent.model ?? item.id) === candidate.merged!.model,
    );
    if (child?.name) {
      return compactModelDisplayName(child.name) ?? child.name;
    }
  }
  if (candidate.agentKind === 'acp') {
    const hostProviderId = !candidate.agentDeviceId ? pluginEngineHostProviderIdFromProviderId(candidate.providerId) : null;
    const key = pluginEngineKeyFromProviderId(candidate.providerId);
    const engine = !candidate.agentDeviceId
      ? options?.pluginEngines?.find((item) => item.providerId === candidate.providerId || (key !== null && item.key === key))
      : undefined;
    if (hostProviderId && options?.providers?.length) {
      const provider = options.providers.find((item) => item.id === hostProviderId);
      const resolved = engine && provider ? resolveHostRoutedPluginProviderModel(engine, provider, candidate.model) : null;
      if (resolved?.model?.name) {
        return compactModelDisplayName(resolved.model.name) ?? resolved.model.name;
      }
      if (provider) {
        for (const agent of ['codex', 'pi', 'claude-code'] as const) {
          const matched = provider.models?.[agent]?.find((item) => item.id === candidate.model);
          if (matched?.name) return compactModelDisplayName(matched.name) ?? matched.name;
        }
      }
    }
    if (candidate.model && candidate.model !== PLUGIN_ENGINE_DEFAULT_MODEL) {
      const matched = engine?.models.find((m) => m.id === candidate.model);
      const raw = matched?.displayName ?? candidate.model;
      return compactModelDisplayName(raw) ?? raw;
    }
    return engine?.name ?? 'default';
  }
  if (!candidate.agentDeviceId && options?.providers?.length) {
    const agent = toCatalogAgent(candidate.agentKind);
    const provider = options.providers.find((item) => item.id === candidate.providerId);
    const matched = provider?.models?.[agent]?.find((item) => item.id === candidate.model);
    if (matched?.name) {
      return compactModelDisplayName(matched.name) ?? matched.name;
    }
  }
  return compactModelDisplayName(candidate.model) ?? (candidate.model.trim() || null);
}

export function isLocalCandidateUsable(
  candidate: ModelGroupCandidate,
  options?: AiModelGroupDiscoveryOptions,
): boolean | undefined {
  if (options?.isCandidateAvailable) {
    const custom = options.isCandidateAvailable(candidate);
    if (custom !== undefined) return custom;
  }
  if (candidate.agentDeviceId) return undefined;
  if (candidate.agentKind === 'acp') {
    if (!options?.pluginEngines) return undefined;
    if (pluginEngineHostProviderIdFromProviderId(candidate.providerId) && !options?.providers) return undefined;
    return isPluginEngineModelRouteAvailable({
      agentKind: 'acp', providerId: candidate.providerId, model: candidate.model, effort: '', fastMode: false,
    }, options.pluginEngines, options.providers);
  }
  if (!options?.providers) return undefined;
  const provider = options.providers.find((item) => item.id === candidate.providerId);
  if (!provider) return false;
  if (!provider.connected || provider.suspended || provider.removed || provider.subscriptionPoolAlias) return false;
  const agent = toCatalogAgent(candidate.agentKind);
  const models = provider.models?.[agent];
  if (!models || models.length === 0) return false;
  return models.some((item) => item.id === candidate.model
    && isModelSelectableForNewRoute(item, { userProvider: provider.source === 'user' }));
}

function summarizeCustomRoute(
  route: ModelGroupRoute,
  config: ModelGroupsConfig,
  options?: AiModelGroupDiscoveryOptions,
): AiCustomRouteSummary {
  const expanded = expandMergedSources(route, config);
  const enabledExpanded = expanded.candidates.filter((item) => !item.off);
  const enabledRows = route.candidates.filter((item) => !item.off);
  const models: string[] = [];
  const seen = new Set<string>();
  for (const row of enabledRows) {
    const label = resolveModelLabel(row, config, options);
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    models.push(label);
    if (models.length >= MAX_DISPLAY_MODELS) break;
  }
  const effort = modelGroupUniformEffort(route) ?? undefined;
  let available: boolean | undefined;
  if (enabledExpanded.length === 0) {
    available = false;
  } else if (options?.providers || options?.pluginEngines || options?.isCandidateAvailable) {
    let anyKnown = false;
    let anyTrue = false;
    let anyUnknown = false;
    for (const candidate of enabledExpanded) {
      const usable = isLocalCandidateUsable(candidate, options);
      if (usable === true) {
        anyKnown = true;
        anyTrue = true;
        break;
      }
      if (usable === false) {
        anyKnown = true;
      } else {
        anyUnknown = true;
      }
    }
    if (anyTrue) available = true;
    else if (anyKnown && !anyUnknown) available = false;
  }
  return {
    id: route.id,
    name: route.name,
    ...(route.note ? { note: route.note } : {}),
    models,
    strategy: route.strategy,
    ...(effort ? { effort } : {}),
    sources: enabledExpanded.length,
    ...(available !== undefined ? { available } : {}),
  };
}

export function localPluginModelTargets(
  config: ModelGroupsConfig,
  routes: readonly ModelGroupRoute[] = config.routes.filter((route) => !route.hidden),
): Array<{ providerId: string; model: string; requireEfforts: false }> {
  const targets = new Map<string, { providerId: string; model: string; requireEfforts: false }>();
  for (const route of routes) {
    const candidates = route.parent ? route.candidates : expandMergedSources(route, config).candidates;
    for (const candidate of candidates) {
      if (candidate.off || candidate.agentKind !== 'acp' || candidate.agentDeviceId) continue;
      if (pluginEngineHostProviderIdFromProviderId(candidate.providerId)) continue;
      const key = `${candidate.providerId}\u0000${candidate.model}`;
      if (!targets.has(key)) {
        targets.set(key, { providerId: candidate.providerId, model: candidate.model, requireEfforts: false });
      }
    }
  }
  return [...targets.values()];
}

export function buildAiModelGroupDiscovery(
  config: ModelGroupsConfig,
  options?: AiModelGroupDiscoveryOptions,
): AiModelGroupDiscoveryResult {
  const visible = config.routes.filter((route) => !route.hidden);
  const customRoutes: AiCustomRouteSummary[] = [];
  const mergedProviderRoutes: AiMergedProviderRouteSummary[] = [];
  for (const route of visible) {
    if (!route.parent) {
      customRoutes.push(summarizeCustomRoute(route, config, options));
      continue;
    }
    const sources = route.candidates.filter((candidate) => !candidate.off).length;
    if (sources <= 0 || route.candidates.every(candidate => candidate.off || isLocalCandidateUsable(candidate, options) === false)) continue;
    mergedProviderRoutes.push({
      id: route.id,
      name: route.name,
      parentName: route.parent.name,
      strategy: route.strategy,
      sources,
    });
  }
  const modelGroups: AiModelGroupSummary[] = [
    ...customRoutes.map((route): AiModelGroupSummary => ({
      id: route.id,
      name: route.name,
      kind: 'custom',
      ...(route.note ? { note: route.note } : {}),
      models: route.models,
      ...(route.effort ? { effort: route.effort } : {}),
      strategy: route.strategy,
      sources: route.sources,
      ...(route.available !== undefined ? { available: route.available } : {}),
    })),
    ...mergedProviderRoutes.map((route): AiModelGroupSummary => ({
      id: route.id,
      name: route.name,
      kind: 'merged_provider',
      parentName: route.parentName,
      strategy: route.strategy,
      sources: route.sources,
    })),
  ];
  return { customRoutes, mergedProviderRoutes, modelGroups };
}
