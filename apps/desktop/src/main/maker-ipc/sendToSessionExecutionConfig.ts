import type { AgentKind, Effort, EngineKind } from '@cindy/maker-core';
import { isSharedTaskPeer, parseProviderSharePeer } from '@cindy/device-link';
import { resolvePermissionModeForOptions } from '@cindy/maker-shared/permission-mode';
import {
  isModelDisabled,
  isModelSelectableForNewRoute,
  isProviderDisabled,
  unifiedModelEntries,
  type ModelDisableOverrides,
  type ProviderView,
} from '@cindy/model-providers';

import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isHostModelXaiSubscription,
  isPluginEngineEffort,
  isPureHostRoutedPluginEngine,
  matchingHostRoutedPluginHarnesses,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
  resolveHostRoutedPluginHarnessEfforts,
  resolveHostRoutedPluginHarnessModelId,
  resolveHostRoutedPluginHarnessModelIds,
  supportsPluginEngineHostModel,
  supportsPluginEngineHostProvider,
  type PluginEngineEffort,
  type PluginEnginePermissionModeId,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';
import {
  budgetModelRequiresApiKey,
  budgetModelRequiresApiKeyMessage,
  resolveRequestedAgentDeviceId,
  type OrcaWorkerProviderRoutingContext,
  type OrcaWorkerProviderSnapshot,
} from './orcaWorkerCreationService.js';

interface ModelCapabilities {
  id: string;
  efforts?: readonly string[];
  defaultEffort?: string | null;
  effortsUnknown?: boolean;
  supportsFastMode?: boolean;
  supportsUltrafastMode?: boolean;
}

export interface SendToSessionExecutionConfig {
  agentKind: AgentKind;
  model: string;
  effort?: Effort;
  fastMode: boolean | 'ultrafast';
  providerId?: string | null;
}

export interface SendToSessionCreateConfig {
  agentKind: EngineKind;
  model: string;
  effort?: Effort;
  fastMode: boolean | 'ultrafast';
  providerId?: string | null;
  permissionMode?: PluginEnginePermissionModeId;
}

export interface SendToSessionExecutionOverrides {
  providerId?: string;
  agentKind?: EngineKind;
  model?: string;
  effort?: Effort;
  fastMode?: boolean | 'ultrafast';
}

export type SendToSessionExecutionConfigResult =
  | { ok: true; config: SendToSessionExecutionConfig }
  | {
      ok: false;
      errorCode:
        | 'INVALID_ARGS'
        | 'BUDGET_MODEL_REQUIRES_API_MODE'
        | 'PROVIDER_ROUTE_UNAVAILABLE';
      message: string;
      modelMissing?: true;
    };

export type SendToSessionCreateConfigResult =
  | { ok: true; config: SendToSessionCreateConfig }
  | Extract<SendToSessionExecutionConfigResult, { ok: false }>;

function normalizeEffort(params: {
  model: ModelCapabilities;
  effort: Effort | undefined;
  explicit: boolean;
}): { ok: true; effort?: Effort } | { ok: false; message: string } {
  const { model, effort, explicit } = params;
  const validEfforts = model.efforts ?? [];
  const defaultEffort = model.defaultEffort ?? undefined;
  if (effort === undefined) {
    return {
      ok: true,
      effort: defaultEffort && validEfforts.includes(defaultEffort)
        ? defaultEffort as Effort
        : undefined,
    };
  }
  if (validEfforts.includes(effort)) return { ok: true, effort };
  if (explicit && model.effortsUnknown === true) return { ok: true, effort };
  if (!explicit) {
    if (effort === 'minimal' && validEfforts.includes('low')) return { ok: true, effort: 'low' };
    if (effort === 'ultra' && validEfforts.includes('max')) return { ok: true, effort: 'max' };
    if (effort === 'ultra' && validEfforts.includes('xhigh')) return { ok: true, effort: 'xhigh' };
    if (effort === 'max' && validEfforts.includes('xhigh')) return { ok: true, effort: 'xhigh' };
    if (effort === 'xhigh' && validEfforts.includes('max')) return { ok: true, effort: 'max' };
    return {
      ok: true,
      effort: defaultEffort && validEfforts.includes(defaultEffort)
        ? defaultEffort as Effort
        : undefined,
    };
  }
  return {
    ok: false,
    message:
      `effort "${effort}" not supported by model "${model.id}". `
      + `valid: ${validEfforts.join(', ') || 'none'}`,
  };
}

function providerRouteUnavailableMessage(agent: AgentKind, model: string): string {
  return (
    `${agent} 当前没有已连接的供应商提供模型 "${model}"，`
    + '请调整模型或在「设置 → 模型供应商」连接对应供应商后重试。'
  );
}

function routeProviderFor(params: {
  agentKind: AgentKind;
  model: string;
  sourceProviderId?: string | null;
  requestedProviderId?: string;
  routeChanged: boolean;
  providerRouting: OrcaWorkerProviderRoutingContext;
}):
  | {
      ok: true;
      provider: OrcaWorkerProviderSnapshot;
      providerId?: string | null;
    }
  | { ok: false; message: string } {
  const {
    agentKind,
    model,
    sourceProviderId,
    routeChanged,
    providerRouting,
  } = params;
  const providers = providerRouting.availability[agentKind] ?? [];
  const offering = providers.filter((provider) => provider.models.includes(model));
  if (offering.length === 0) {
    return { ok: false, message: providerRouteUnavailableMessage(agentKind, model) };
  }

  const selectedId = params.requestedProviderId ?? (routeChanged ? undefined : sourceProviderId);
  if (selectedId) {
    const selected = offering.find((provider) => provider.id === selectedId);
    if (!selected) {
      return {
        ok: false,
        message:
          `供应商 "${selectedId}" 当前未连接，或不再为 ${agentKind} 提供模型 "${model}"。`
          + '请在「设置 → 模型供应商」检查连接与模型配置后重试。',
      };
    }
    return { ok: true, provider: selected, providerId: selectedId };
  }

  const defaultProviderId = providerRouting.resolveDefaultProviderIdForModel(agentKind, model);
  const provider = defaultProviderId
    ? offering.find((candidate) => candidate.id === defaultProviderId)
    : undefined;
  if (!provider) {
    return { ok: false, message: providerRouteUnavailableMessage(agentKind, model) };
  }
  return {
    ok: true,
    provider,
    providerId: routeChanged
      ? (provider.requiresExplicitRoute ? provider.id : null)
      : sourceProviderId,
  };
}

export function resolveSendToSessionExecutionConfig(params: {
  source: SendToSessionExecutionConfig;
  overrides: Omit<SendToSessionExecutionOverrides, 'agentKind'> & { agentKind?: AgentKind };
  availableModels: readonly ModelCapabilities[];
  providerRouting: OrcaWorkerProviderRoutingContext;
  hasCindyAiApiKey: boolean;
  locationChanged?: boolean;
  forceRouteChanged?: boolean;
}): SendToSessionExecutionConfigResult {
  const { source, overrides } = params;
  const agentKind = overrides.agentKind ?? source.agentKind;
  const model = overrides.model ?? source.model;
  const modelCapabilities = params.availableModels.find((candidate) => candidate.id === model);
  if (!modelCapabilities) {
    return {
      ok: false,
      modelMissing: true,
      errorCode: params.locationChanged ? 'PROVIDER_ROUTE_UNAVAILABLE' : 'INVALID_ARGS',
      message:
        `model "${model}" not available for ${agentKind}`
        + `${params.locationChanged ? ' on the selected agent_device_id' : ''}. `
        + `valid: ${params.availableModels.map((candidate) => candidate.id).join(', ') || 'none'}`,
    };
  }

  const routeChanged = params.locationChanged === true
    || params.forceRouteChanged === true
    || agentKind !== source.agentKind
    || model !== source.model
    || (overrides.providerId !== undefined && overrides.providerId !== source.providerId);
  const budgetRouteProviderId = overrides.providerId ?? (!routeChanged && source.providerId
    ? source.providerId
    : params.providerRouting.resolveDefaultProviderIdForModel(agentKind, model));
  if (
    budgetModelRequiresApiKey(agentKind, model, params.hasCindyAiApiKey)
    && (budgetRouteProviderId === null || budgetRouteProviderId === 'xd')
  ) {
    return {
      ok: false,
      errorCode: 'BUDGET_MODEL_REQUIRES_API_MODE',
      message: budgetModelRequiresApiKeyMessage(model),
    };
  }

  const route = routeProviderFor({
    agentKind,
    model,
    sourceProviderId: source.providerId,
    requestedProviderId: overrides.providerId,
    routeChanged,
    providerRouting: params.providerRouting,
  });
  if (!route.ok) {
    return {
      ok: false,
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      message: route.message,
    };
  }

  const routeEffortMeta = route.provider.effortMetaByModel?.[model];
  const effortCapabilities = routeEffortMeta
    ? {
        id: model,
        efforts: routeEffortMeta.efforts,
        defaultEffort: routeEffortMeta.defaultEffort,
        effortsUnknown: routeEffortMeta.effortsUnknown,
      }
    : modelCapabilities;
  const normalizedEffort = normalizeEffort({
    model: effortCapabilities,
    effort: overrides.effort ?? source.effort,
    explicit: overrides.effort !== undefined,
  });
  if (!normalizedEffort.ok) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      message: normalizedEffort.message,
    };
  }

  const supportsFast = route.provider.fastModels
    ? route.provider.fastModels.includes(model)
    : modelCapabilities.supportsFastMode === true;
  const supportsUltrafast = agentKind === 'codex'
    && route.provider.ultrafastModels?.includes(model) === true;
  if (overrides.fastMode && (!supportsFast || (overrides.fastMode === 'ultrafast' && !supportsUltrafast))) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      message: `fast mode is not supported by ${agentKind} model "${model}"`,
    };
  }
  const fastMode = overrides.fastMode
    ?? (source.fastMode === 'ultrafast'
      ? (supportsFast && supportsUltrafast ? source.fastMode : false)
      : routeChanged ? (supportsFast ? source.fastMode : false) : source.fastMode);
  const effort = overrides.effort !== undefined || routeChanged
    ? normalizedEffort.effort
    : source.effort;

  return {
    ok: true,
    config: {
      agentKind,
      model,
      effort,
      fastMode,
      providerId: route.providerId,
    },
  };
}

export interface SendToSessionRoutingSnapshot {
  availableModels: readonly ModelCapabilities[];
  providerRouting: OrcaWorkerProviderRoutingContext;
  hasCindyAiApiKey: boolean;
}

export type SendToSessionCreateRouteResult =
  | { ok: true; agentDeviceId: string | null; config: SendToSessionCreateConfig }
  | Extract<SendToSessionExecutionConfigResult, { ok: false }>;

export interface SendToSessionHostModelCatalog {
  providers: readonly ProviderView[];
  hostModelAccess?: ModelDisableOverrides;
}

function normalizeHostProviderForMatch(provider: ProviderView): ProviderView {
  return provider.id === 'xai' && provider.source === 'builtin' && !provider.auth?.native
    ? { ...provider, auth: { ...provider.auth, native: 'xai' as const } }
    : provider;
}

function stripXaiSubscriptionModelPrefix(modelId: string, hostProviderId: string): string {
  const trimmed = modelId.trim();
  if (trimmed.startsWith('xai/')) return trimmed.slice('xai/'.length);
  if (trimmed.startsWith('x-ai/')) return trimmed.slice('x-ai/'.length);
  if (trimmed.startsWith(`${hostProviderId}/`)) return trimmed.slice(hostProviderId.length + 1);
  return trimmed;
}

function isHostRoutedModelDisabled(
  hostProviderId: string,
  modelId: string,
  hostModelAccess?: ModelDisableOverrides,
  provider?: Pick<ProviderView, 'auth'> | null,
): boolean {
  if (!hostModelAccess) return false;
  if (isProviderDisabled(hostModelAccess, hostProviderId)) return true;
  if (!isHostModelXaiSubscription(hostProviderId, provider)) {
    return isModelDisabled(hostModelAccess, hostProviderId, modelId);
  }
  const bare = stripXaiSubscriptionModelPrefix(modelId, hostProviderId);
  const modelIds = bare
    ? [...new Set([modelId, bare, `xai/${bare}`, `x-ai/${bare}`, `${hostProviderId}/${bare}`])]
    : [modelId];
  return modelIds.some((mid) => isModelDisabled(hostModelAccess, hostProviderId, mid));
}

function resolvePluginEnginePermissionMode(
  sourcePermissionMode: string | null | undefined,
  engine: Pick<PluginEngineView, 'permissionModes' | 'defaultPermissionMode'>,
): PluginEnginePermissionModeId | undefined {
  if (!sourcePermissionMode) return undefined;
  return engine.permissionModes.length > 0
    ? (resolvePermissionModeForOptions(
        sourcePermissionMode,
        engine.permissionModes.map((mode) => mode.id),
        engine.defaultPermissionMode,
      ) as PluginEnginePermissionModeId)
    : (sourcePermissionMode === 'bypassPermissions' ? 'bypassPermissions' : 'ask');
}

function resolveHostRoutedPluginEngineConfig(params: {
  source: {
    agentKind: EngineKind;
    model: string;
    effort?: Effort;
    providerId?: string | null;
    permissionMode?: string | null;
  };
  overrides: SendToSessionExecutionOverrides;
  engine: PluginEngineView;
  pureHostRouted: boolean;
  providerId: string;
  hostProviderId: string;
  agentDeviceId: string | null;
  locationChanged: boolean;
  hostModelCatalog?: SendToSessionHostModelCatalog;
}): SendToSessionCreateConfigResult {
  const {
    source,
    overrides,
    engine,
    pureHostRouted,
    providerId,
    hostProviderId,
    agentDeviceId,
    locationChanged,
    hostModelCatalog,
  } = params;
  if (agentDeviceId !== null) {
    return {
      ok: false,
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      message: `宿主模型路由插件引擎 "${providerId}" 仅支持在本机运行。如要使用本机插件引擎，请传 provider_device_id="local"。`,
    };
  }

  const samePluginEngine = source.agentKind === 'acp' && source.providerId?.trim() === providerId;
  let model: string;
  if (overrides.model !== undefined) {
    if (!overrides.model.trim()) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        message: 'model must not be empty',
      };
    }
    model = overrides.model.trim();
  } else {
    model = samePluginEngine && source.model.trim() ? source.model.trim() : PLUGIN_ENGINE_DEFAULT_MODEL;
  }

  if (model === PLUGIN_ENGINE_DEFAULT_MODEL) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      message:
        `${engine.name} 搭配宿主模型供应商 "${hostProviderId}" 运行时不能使用 "default"，`
        + '请指定 list_available_models 返回的具体模型 id。',
    };
  }

  if (!hostModelCatalog) {
    return {
      ok: false,
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      message: `当前宿主无法校验插件引擎 "${engine.name}" 的宿主模型供应商 "${hostProviderId}"。`,
    };
  }

  const { providers, hostModelAccess } = hostModelCatalog;
  const rawProvider = providers.find((item) => item.id === hostProviderId);
  const provider = rawProvider ? normalizeHostProviderForMatch(rawProvider) : undefined;
  const isXaiSub = (id: string) =>
    provider && id === provider.id
      ? isHostModelXaiSubscription(id, provider)
      : isHostModelXaiSubscription(id);

  if (!supportsPluginEngineHostProvider(engine, hostProviderId, isXaiSub)) {
    return {
      ok: false,
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      message: `${engine.name} 不支持绑定宿主模型供应商 "${hostProviderId}"，请重新选择模型或引擎。`,
    };
  }
  if (isXaiSub(hostProviderId) && !engine.hostModelRouting?.protocols.includes('openai-responses')) {
    return {
      ok: false,
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      message: `${engine.name} 不支持宿主模型供应商 "${hostProviderId}" 所需的 openai-responses 协议，请重新选择模型或引擎。`,
    };
  }
  if (isProviderDisabled(hostModelAccess, hostProviderId) || provider?.suspended === true) {
    return {
      ok: false,
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      message: `所选模型供应商 "${hostProviderId}" 已在「设置 → 模型供应商」中停用。启用后才能用它运行任务。`,
    };
  }
  if (!provider || !provider.connected) {
    return {
      ok: false,
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      message: `宿主模型供应商 "${hostProviderId}" 当前未连接或不可用。请在「设置 → 模型供应商」检查连接后重试。`,
    };
  }
  if (isHostRoutedModelDisabled(hostProviderId, model, hostModelAccess, provider)) {
    return {
      ok: false,
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      message: `所选模型 "${model}" 已在「设置 → 模型供应商」中关闭。请重新选择模型。`,
    };
  }
  if (!supportsPluginEngineHostModel(engine, hostProviderId, model, isXaiSub)) {
    return {
      ok: false,
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      message: `${engine.name} 未绑定宿主模型 "${model}"（供应商 "${hostProviderId}"）。`,
    };
  }

  const activeProviders = providers
    .filter((item) =>
      item.connected
      && item.suspended !== true
      && !isProviderDisabled(hostModelAccess, item.id),
    )
    .map(normalizeHostProviderForMatch);
  const matchEngine = pureHostRouted
    ? { ...engine, suspended: undefined, hidden: undefined }
    : { ...engine, hidden: undefined };

  const compatibleModels = new Map<
    string,
    { efforts: PluginEngineEffort[]; defaultEffort: PluginEngineEffort | '' }
  >();
  const compatibleXaiModels = new Map<
    string,
    { efforts: PluginEngineEffort[]; defaultEffort: PluginEngineEffort | '' }
  >();
  const canonicalValidModels: string[] = [];
  const isXaiProvider = isHostModelXaiSubscription(hostProviderId, provider);

  const entries = unifiedModelEntries({
    providers: activeProviders,
    includeHiddenProviders: true,
    scope: 'draft',
  }).filter((entry) => entry.providerId === hostProviderId);

  for (const entry of entries) {
    if (matchingHostRoutedPluginHarnesses([matchEngine], entry, null, provider).length === 0) continue;
    const canonicalId = resolveHostRoutedPluginHarnessModelId(
      engine,
      entry,
      entry.recommended,
      entry.capabilities[entry.recommended]?.wireModelId ?? entry.modelId,
      provider,
    );
    if (
      canonicalId
      && canonicalId !== PLUGIN_ENGINE_DEFAULT_MODEL
      && !isHostRoutedModelDisabled(hostProviderId, canonicalId, hostModelAccess, provider)
      && supportsPluginEngineHostModel(engine, hostProviderId, canonicalId, isXaiSub)
      && !canonicalValidModels.includes(canonicalId)
    ) {
      canonicalValidModels.push(canonicalId);
    }
    for (const { agent: candidateAgent, modelId: candidateModelId } of resolveHostRoutedPluginHarnessModelIds(engine, entry, provider)) {
      if (!candidateModelId || candidateModelId === PLUGIN_ENGINE_DEFAULT_MODEL) continue;
      if (isHostRoutedModelDisabled(hostProviderId, candidateModelId, hostModelAccess, provider)) continue;
      if (!supportsPluginEngineHostModel(engine, hostProviderId, candidateModelId, isXaiSub)) continue;
      const effortMeta = resolveHostRoutedPluginHarnessEfforts(engine, entry, candidateAgent ?? entry.recommended, provider);
      if (!compatibleModels.has(candidateModelId)) {
        compatibleModels.set(candidateModelId, effortMeta);
      }
      if (isXaiProvider) {
        const bareId = stripXaiSubscriptionModelPrefix(candidateModelId, hostProviderId);
        if (bareId && !compatibleXaiModels.has(bareId)) {
          compatibleXaiModels.set(bareId, effortMeta);
        }
      }
    }
  }

  if (provider.source === 'organization' && provider.byokPluginModels?.length) {
    for (const item of provider.byokPluginModels) {
      if (!item.id || item.id === PLUGIN_ENGINE_DEFAULT_MODEL) continue;
      if (!isModelSelectableForNewRoute(item)) continue;
      if (isHostRoutedModelDisabled(hostProviderId, item.id, hostModelAccess, provider)) continue;
      const syntheticEntry = { providerId: provider.id, modelId: item.id, capabilities: {} };
      if (matchingHostRoutedPluginHarnesses([matchEngine], syntheticEntry, null, provider).length === 0) continue;
      if (!canonicalValidModels.includes(item.id)) canonicalValidModels.push(item.id);
      if (!compatibleModels.has(item.id)) {
        const efforts = (item.efforts ?? []).filter(isPluginEngineEffort);
        const defaultEffort = isPluginEngineEffort(item.defaultEffort) && efforts.includes(item.defaultEffort)
          ? item.defaultEffort
          : '';
        compatibleModels.set(item.id, { efforts, defaultEffort });
      }
    }
  }

  const matchedModel = compatibleModels.get(model)
    ?? (isXaiProvider ? compatibleXaiModels.get(stripXaiSubscriptionModelPrefix(model, hostProviderId)) : undefined);
  if (!matchedModel) {
    const bareModel = isXaiProvider ? stripXaiSubscriptionModelPrefix(model, hostProviderId) : model;
    const disabledInProvider = Object.values(provider.models).some((list) =>
      list?.some((item) => item.disabled === true && (
        item.id === model
        || (isXaiProvider && stripXaiSubscriptionModelPrefix(item.id, hostProviderId) === bareModel)
      )),
    ) || provider.byokPluginModels?.some((item) => item.disabled === true && item.id === model) === true;
    if (disabledInProvider) {
      return {
        ok: false,
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
        message: `所选模型 "${model}" 已在「设置 → 模型供应商」中关闭。请重新选择模型。`,
      };
    }
    if (compatibleModels.size === 0) {
      return {
        ok: false,
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
        message: `${engine.name} 当前在宿主模型供应商 "${hostProviderId}" 上没有兼容的可用模型。`,
      };
    }
    return {
      ok: false,
      errorCode: locationChanged ? 'PROVIDER_ROUTE_UNAVAILABLE' : 'INVALID_ARGS',
      message:
        `model "${model}" not available for plugin engine "${engine.name}" (${providerId}). `
        + `valid: ${canonicalValidModels.join(', ') || 'none'}`,
    };
  }

  const offered = matchedModel.efforts;
  let effort: Effort | undefined;
  if (overrides.effort !== undefined) {
    if (!isPluginEngineEffort(overrides.effort) || !offered.includes(overrides.effort)) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        message:
          `effort "${overrides.effort}" not supported by model "${model}". `
          + `valid: ${offered.join(', ') || 'none'}`,
      };
    }
    effort = overrides.effort;
  } else {
    const sameModel = samePluginEngine && model === source.model.trim();
    if (sameModel && isPluginEngineEffort(source.effort) && offered.includes(source.effort)) {
      effort = source.effort;
    } else if (matchedModel.defaultEffort && offered.includes(matchedModel.defaultEffort)) {
      effort = matchedModel.defaultEffort;
    }
  }

  const permissionMode = resolvePluginEnginePermissionMode(source.permissionMode, engine);
  return {
    ok: true,
    config: {
      agentKind: 'acp',
      model,
      effort,
      fastMode: false,
      providerId,
      ...(permissionMode ? { permissionMode } : {}),
    },
  };
}

export function resolveSendToSessionPluginEngineConfig(params: {
  source: {
    agentKind: EngineKind;
    model: string;
    effort?: Effort;
    providerId?: string | null;
    permissionMode?: string | null;
  };
  overrides: SendToSessionExecutionOverrides;
  engines: readonly PluginEngineView[];
  agentDeviceId: string | null;
  locationChanged: boolean;
  hostModelCatalog?: SendToSessionHostModelCatalog;
}): SendToSessionCreateConfigResult {
  const { source, overrides, engines, agentDeviceId, locationChanged, hostModelCatalog } = params;
  if (overrides.fastMode) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      message: 'fast mode is not supported by plugin engine (acp)',
    };
  }

  let providerId: string;
  if (overrides.providerId !== undefined) {
    const trimmed = overrides.providerId.trim();
    if (!pluginEngineKeyFromProviderId(trimmed)) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        message:
          `provider_id "${overrides.providerId}" is not a valid plugin engine id; `
          + 'pass plugin_engines[].provider_id (acp-plugin:...) from list_available_models',
      };
    }
    providerId = trimmed;
  } else if (source.agentKind === 'acp' && pluginEngineKeyFromProviderId(source.providerId)) {
    providerId = source.providerId!.trim();
  } else {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      message:
        'agent_kind "acp" requires provider_id (acp-plugin:...) from list_available_models plugin_engines',
    };
  }

  const key = pluginEngineKeyFromProviderId(providerId)!;
  const hostProviderId = pluginEngineHostProviderIdFromProviderId(providerId);
  const engine = engines.find((item) => item.key === key);
  if (!engine) {
    return {
      ok: false,
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      message: agentDeviceId
        ? `目标位置 "${agentDeviceId}" 当前未开放插件引擎 "${providerId}"。如要使用本机插件引擎，请传 provider_device_id="local"。`
        : `插件引擎 "${providerId}" 不可用（对应插件未安装、已停用或已卸载）。`,
    };
  }
  const pureHostRouted = isPureHostRoutedPluginEngine(engine);
  if (!pureHostRouted && engine.suspended) {
    return {
      ok: false,
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      message: `${engine.name} 已在「设置 → 模型供应商」中停用。启用后才能用它运行任务。`,
    };
  }
  if (engine.availability.state === 'unavailable') {
    const hint = engine.availability.message?.trim();
    return {
      ok: false,
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      message: hint ? `${engine.name} 当前不可用：${hint}` : `${engine.name} 当前不可用。`,
    };
  }

  if (hostProviderId) {
    return resolveHostRoutedPluginEngineConfig({
      source,
      overrides,
      engine,
      pureHostRouted,
      providerId,
      hostProviderId,
      agentDeviceId,
      locationChanged,
      hostModelCatalog,
    });
  }
  if (pureHostRouted) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      message:
        `${engine.name} 仅支持搭配宿主模型运行，请使用 list_available_models 返回的带宿主供应商后缀的 `
        + 'provider_id（acp-plugin:…@…）与具体模型，不能使用 default。',
    };
  }

  const samePluginEngine = source.agentKind === 'acp' && source.providerId?.trim() === providerId;
  let model: string;
  if (overrides.model !== undefined) {
    if (!overrides.model.trim()) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        message: 'model must not be empty',
      };
    }
    model = overrides.model;
  } else {
    model = samePluginEngine && source.model.trim() ? source.model : PLUGIN_ENGINE_DEFAULT_MODEL;
  }

  if (engine.disabledModels?.some((item) => item.id === model)) {
    return {
      ok: false,
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      message: `${engine.name} 的这个模型已在「设置 → 模型供应商」中关闭。请重新选择模型。`,
    };
  }
  const validModels = [
    ...(engine.defaultModelAllowed === false ? [] : [PLUGIN_ENGINE_DEFAULT_MODEL]),
    ...engine.models.map((item) => item.id),
  ];
  if (model === PLUGIN_ENGINE_DEFAULT_MODEL && engine.defaultModelAllowed === false) {
    return {
      ok: false,
      errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
      message:
        `${engine.name} 当前没有开放默认模型（有模型已关闭或受限），请明确指定可用模型。`
        + `valid: ${validModels.join(', ') || 'none'}`,
    };
  }
  const listedModel = engine.models.find((item) => item.id === model);
  if (model !== PLUGIN_ENGINE_DEFAULT_MODEL && !listedModel) {
    if (engine.defaultModelAllowed === false) {
      return {
        ok: false,
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
        message: `${engine.name} 当前没有开放这个模型。valid: ${validModels.join(', ') || 'none'}`,
      };
    }
    if (engine.models.length > 0 || overrides.model !== undefined || locationChanged) {
      return {
        ok: false,
        errorCode: locationChanged ? 'PROVIDER_ROUTE_UNAVAILABLE' : 'INVALID_ARGS',
        message:
          `model "${model}" not available for plugin engine "${engine.name}" (${providerId})`
          + `${locationChanged ? (agentDeviceId ? ` on provider_device_id "${agentDeviceId}"` : ' on the local computer') : ''}. `
          + `valid: ${validModels.join(', ') || 'none'}`,
      };
    }
  }

  const offered = listedModel?.efforts ?? [];
  const saved = engine.modelEfforts?.[model];
  let effort: Effort | undefined;
  if (overrides.effort !== undefined) {
    if (!isPluginEngineEffort(overrides.effort) || !offered.includes(overrides.effort)) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        message:
          `effort "${overrides.effort}" not supported by model "${model}". `
          + `valid: ${offered.join(', ') || 'none'}`,
      };
    }
    effort = overrides.effort;
  } else {
    const sameModel = samePluginEngine && model === source.model;
    if (sameModel && isPluginEngineEffort(source.effort) && offered.includes(source.effort)) {
      effort = source.effort;
    } else if (saved && offered.includes(saved)) {
      effort = saved;
    }
  }

  const permissionMode = resolvePluginEnginePermissionMode(source.permissionMode, engine);

  return {
    ok: true,
    config: {
      agentKind: 'acp',
      model,
      effort,
      fastMode: false,
      providerId,
      ...(permissionMode ? { permissionMode } : {}),
    },
  };
}

export async function resolveSendToSessionCreateRoute(
  params: {
    source: SendToSessionCreateConfig;
    sourceAgentDeviceId: string | null;
    sourceIsSsh: boolean;
    requestedAgentDeviceId?: string | null;
    overrides?: SendToSessionExecutionOverrides;
  },
  deps: {
    isSelfDeviceId: (deviceId: string) => boolean;
    readLocalRouting: (agentKind: AgentKind) => Promise<SendToSessionRoutingSnapshot>;
    readDeviceRouting: (deviceId: string, agentKind: AgentKind) => Promise<SendToSessionRoutingSnapshot>;
    readLocalPluginEngines?: () => readonly PluginEngineView[];
    readLocalHostModelCatalog?: () => Promise<SendToSessionHostModelCatalog>;
    readDevicePluginEngines?: (deviceId: string) => Promise<readonly PluginEngineView[]>;
  },
): Promise<SendToSessionCreateRouteResult> {
  const location = resolveRequestedAgentDeviceId({
    requested: params.requestedAgentDeviceId,
    inherited: params.sourceAgentDeviceId,
    sourceIsSsh: params.sourceIsSsh,
    isSelfDeviceId: deps.isSelfDeviceId,
  });
  if (!location.ok) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      message: location.reason === 'invalid_format'
        ? 'agent_device_id must be "local", a device id or a shared provider id'
        : 'the source task runs its Agent on an SSH host; agent_device_id is not supported',
    };
  }
  const agentDeviceId = location.agentDeviceId;
  if (params.sourceIsSsh && params.requestedAgentDeviceId !== undefined) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      message: 'the source task runs its Agent on an SSH host; agent_device_id is not supported',
    };
  }
  const locationChanged = agentDeviceId !== params.sourceAgentDeviceId;
  const overrides = params.overrides ?? {};
  const hasOverrides = overrides.agentKind !== undefined
    || overrides.model !== undefined
    || overrides.providerId !== undefined
    || overrides.effort !== undefined
    || overrides.fastMode !== undefined;
  const targetAgentKind: EngineKind = overrides.agentKind ?? params.source.agentKind;

  if (targetAgentKind === 'acp') {
    if (params.sourceIsSsh) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        message: '插件引擎不能在 SSH 工作区里运行。',
      };
    }
    if (agentDeviceId && (isSharedTaskPeer(agentDeviceId) || Boolean(parseProviderSharePeer(agentDeviceId)))) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        message: '无效的插件引擎运行位置。',
      };
    }
    if (!locationChanged && !hasOverrides && agentDeviceId !== null) {
      return { ok: true, agentDeviceId, config: { ...params.source, fastMode: false } };
    }
    let engines: readonly PluginEngineView[];
    let hostModelCatalog: SendToSessionHostModelCatalog | undefined;
    if (agentDeviceId === null) {
      if (!deps.readLocalPluginEngines) {
        if (!locationChanged && !hasOverrides) {
          return { ok: true, agentDeviceId, config: { ...params.source, fastMode: false } };
        }
        return {
          ok: false,
          errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
          message: 'plugin engines are unavailable in this host',
        };
      }
      engines = deps.readLocalPluginEngines();
      const targetProviderId = overrides.providerId !== undefined
        ? overrides.providerId.trim()
        : (params.source.agentKind === 'acp' ? params.source.providerId?.trim() : undefined);
      if (pluginEngineHostProviderIdFromProviderId(targetProviderId) && deps.readLocalHostModelCatalog) {
        hostModelCatalog = await deps.readLocalHostModelCatalog();
      }
    } else {
      if (!deps.readDevicePluginEngines) {
        return {
          ok: false,
          errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
          message: `cannot read plugin engines of agent_device_id "${agentDeviceId}"`,
        };
      }
      try {
        engines = await deps.readDevicePluginEngines(agentDeviceId);
      } catch (err) {
        if (!locationChanged && params.source.agentKind === 'acp') throw err;
        return {
          ok: false,
          errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
          message:
            `cannot read plugin engines of agent_device_id "${agentDeviceId}" `
            + `(offline, remote control off, or share unavailable): ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    const resolved = resolveSendToSessionPluginEngineConfig({
      source: params.source,
      overrides,
      engines,
      agentDeviceId,
      locationChanged,
      ...(hostModelCatalog ? { hostModelCatalog } : {}),
    });
    return resolved.ok ? { ok: true, agentDeviceId, config: resolved.config } : resolved;
  }

  if (overrides.providerId !== undefined && pluginEngineKeyFromProviderId(overrides.providerId)) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      message: `provider_id "${overrides.providerId}" 是插件引擎，使用它时请同时传 agent_kind="acp"。`,
    };
  }
  if (overrides.providerId !== undefined && (agentDeviceId !== null || params.sourceIsSsh)) {
    return { ok: false, errorCode: 'INVALID_ARGS', message: 'provider_id 仅支持本机供应商连接。' };
  }
  if (!locationChanged && !hasOverrides) return { ok: true, agentDeviceId, config: params.source };

  const agentKind: AgentKind = targetAgentKind;
  let routing: SendToSessionRoutingSnapshot;
  if (agentDeviceId === null) {
    routing = await deps.readLocalRouting(agentKind);
  } else {
    try {
      routing = await deps.readDeviceRouting(agentDeviceId, agentKind);
    } catch (err) {
      if (!locationChanged) throw err;
      return {
        ok: false,
        errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
        message:
          `cannot read providers of agent_device_id "${agentDeviceId}" `
          + `(offline, remote control off, or share unavailable): ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  const fromPluginEngine = params.source.agentKind === 'acp';
  const builtInSource: SendToSessionExecutionConfig = fromPluginEngine
    ? {
        agentKind,
        model: overrides.model ?? '',
        effort: undefined,
        fastMode: false,
        providerId: undefined,
      }
    : {
        agentKind: params.source.agentKind as AgentKind,
        model: params.source.model,
        effort: params.source.effort,
        fastMode: params.source.fastMode,
        providerId: params.source.providerId,
      };
  const resolved = resolveSendToSessionExecutionConfig({
    source: builtInSource,
    overrides: { ...overrides, agentKind },
    ...routing,
    locationChanged,
    forceRouteChanged: fromPluginEngine,
  });
  return resolved.ok ? { ok: true, agentDeviceId, config: resolved.config }
    : { ok: false, errorCode: resolved.errorCode, message: resolved.message };
}
