/**
 * 给 AI 模型发现接口（list_available_models、schedule_list_models、跨电脑 readModels）投影智能路由摘要：
 * - 自定义路由（!route.parent）与按供应商合并路由（!!route.parent）明确分离，让调用方把自定义路由置顶在可用模型同层最前；
 * - 只列未隐藏的路由（!route.hidden），绝不把已隐藏或退化的内部展开项塞给 AI；
 * - models 仅返回去重后的模型短显示名，绝不夹带供应商名、邮箱、账号槽位或设备名。
 */
import { compactModelDisplayName, isModelSelectableForNewRoute, type AgentKind, type ProviderView } from '@cindy/model-providers';
import { PLUGIN_ENGINE_DEFAULT_MODEL, type PluginEngineView } from '../../shared/pluginEngines.js';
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
  /** 本机已加载的供应商目录：用于解析模型短显示名与粗略判断本机候选是否可用。 */
  providers?: readonly ProviderView[];
  /** 本机开放的插件执行引擎：用于解析 ACP 候选的显示名与可用性。 */
  pluginEngines?: readonly PluginEngineView[];
  /** 可选额外可用性回调（true = 可用，false = 不可用，undefined = 未知）。 */
  isCandidateAvailable?: (candidate: ModelGroupCandidate) => boolean | undefined;
}

const MAX_DISPLAY_MODELS = 8;

function toCatalogAgent(kind: Exclude<ModelGroupAgentKind, 'acp'>): AgentKind {
  return kind === 'cc' ? 'claude-code' : kind;
}

function resolveModelLabel(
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
    const engine = !candidate.agentDeviceId
      ? options?.pluginEngines?.find((item) => item.providerId === candidate.providerId)
      : undefined;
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

function isLocalCandidateUsable(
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
    return isPluginEngineModelRouteAvailable({
      agentKind: 'acp', providerId: candidate.providerId, model: candidate.model, effort: '', fastMode: false,
    }, options.pluginEngines);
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
    if (sources <= 0) continue;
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
