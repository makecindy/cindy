import type { AgentKind, Effort, EngineKind } from '@cindy/maker-core';
import { convergeFastMode, offersFastMode } from '@cindy/maker-shared/agent-capabilities';
import { isSharedTaskPeer, parseProviderSharePeer } from '@cindy/device-link';
import { resolvePermissionModeForOptions } from '@cindy/maker-shared/permission-mode';

import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isPluginEngineEffort,
  isPureHostRoutedPluginEngine,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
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

import { resolveHostRoutedEngineModel, type PluginEngineHostCatalog } from './pluginEngineHostCatalog.js';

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
        | 'PROVIDER_ROUTE_UNAVAILABLE'
        | 'MODEL_CATALOG_UNCONFIRMED';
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
    if (effort === 'persistent' && validEfforts.includes('ultra')) return { ok: true, effort: 'ultra' };
    if ((effort === 'ultra' || effort === 'persistent') && validEfforts.includes('max')) return { ok: true, effort: 'max' };
    if ((effort === 'ultra' || effort === 'persistent') && validEfforts.includes('xhigh')) return { ok: true, effort: 'xhigh' };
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

function resolvePluginEngineModel(
  source: Pick<SendToSessionCreateConfig, 'agentKind' | 'providerId' | 'model'>,
  providerId: string | undefined,
  modelOverride: string | undefined,
) {
  const samePluginEngine = source.agentKind === 'acp' && source.providerId?.trim() === providerId;
  const model = modelOverride ?? (samePluginEngine && source.model.trim() ? source.model : PLUGIN_ENGINE_DEFAULT_MODEL);
  return { samePluginEngine, model };
}

export function resolveSendToSessionPluginEngineConfig(params: {
  source: {
    agentKind: EngineKind;
    model: string;
    effort?: Effort;
    fastMode?: boolean | 'ultrafast';
    providerId?: string | null;
    permissionMode?: string | null;
  };
  overrides: SendToSessionExecutionOverrides;
  engines: readonly PluginEngineView[];
  agentDeviceId: string | null;
  locationChanged: boolean;
  hostCatalog?: PluginEngineHostCatalog;
  validateLocalHostRoutes?: boolean;
  localPluginEngineSettingsOf?: (provider: { key: string }) => { disabledModels?: readonly string[] };
}): SendToSessionCreateConfigResult {
  const { source, overrides, engines, agentDeviceId, locationChanged } = params;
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
  if (engine.suspended) {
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

  const validateHostRoute = agentDeviceId === null && params.validateLocalHostRoutes;
  const hostProviderId = validateHostRoute ? pluginEngineHostProviderIdFromProviderId(providerId) : null;
  if (validateHostRoute && isPureHostRoutedPluginEngine(engine) && !hostProviderId) {
    return { ok: false, errorCode: 'INVALID_ARGS', message: '请从 list_available_models 选择带宿主供应商的插件引擎 provider_id。' };
  }
  const { samePluginEngine, model: requestedModel } = resolvePluginEngineModel(source, providerId, overrides.model);
  const hostModel = requestedModel.trim();
  if (hostProviderId && (!hostModel || hostModel === PLUGIN_ENGINE_DEFAULT_MODEL)) {
    return { ok: false, errorCode: 'INVALID_ARGS', message: `${engine.name} 需要指定具体的宿主模型。` };
  }
  const routedModel = hostProviderId && params.hostCatalog
    ? resolveHostRoutedEngineModel(engine, params.hostCatalog, hostProviderId, hostModel)
    : undefined;
  if (hostProviderId && !routedModel) {
    return { ok: false, errorCode: 'PROVIDER_ROUTE_UNAVAILABLE', message: '所选宿主模型当前不可用，请从 list_available_models 重新选择。' };
  }

  if (!hostModel) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      message: 'model must not be empty',
    };
  }
  const model = routedModel?.id ?? requestedModel;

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
  const listedModel = routedModel ?? engine.models.find((item) => item.id === model);
  if (model !== PLUGIN_ENGINE_DEFAULT_MODEL && !listedModel) {
    if (engine.defaultModelAllowed === false) {
      if (agentDeviceId === null && !engine.models.length && !engine.disabledModels?.length) {
        const disabledModels = params.localPluginEngineSettingsOf?.({ key })?.disabledModels;
        if (disabledModels?.includes(model)) {
          return {
            ok: false,
            errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
            message: `${engine.name} 的这个模型已在「设置 → 模型供应商」中关闭。请重新选择模型。`,
          };
        }
        return {
          ok: false,
          errorCode: 'MODEL_CATALOG_UNCONFIRMED',
          message: '模型列表暂无法确认，已保留所选模型，稍后刷新重试。',
        };
      }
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
  const speeds = pluginEngineHostProviderIdFromProviderId(providerId)
    ? undefined : engine.models.find((item) => item.id === model)?.speeds;
  if (overrides.fastMode !== undefined && !offersFastMode(speeds, overrides.fastMode)) {
    return {
      ok: false,
      errorCode: 'INVALID_ARGS',
      message: `fast "${overrides.fastMode}" not supported by model "${model}". valid speeds: ${speeds?.join(', ') ?? 'standard'}`,
    };
  }
  const fastMode = convergeFastMode(speeds, overrides.fastMode ?? (samePluginEngine && source.fastMode));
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
    const sameModel = samePluginEngine && (model === source.model || (routedModel && overrides.model === undefined));
    if (sameModel && isPluginEngineEffort(source.effort) && offered.includes(source.effort)) {
      effort = source.effort;
    } else if (saved && offered.includes(saved)) {
      effort = saved;
    } else if (routedModel?.defaultEffort) {
      effort = routedModel.defaultEffort;
    }
  }

  let permissionMode: PluginEnginePermissionModeId | undefined;
  if (source.permissionMode) {
    permissionMode = engine.permissionModes.length > 0
      ? (resolvePermissionModeForOptions(
          source.permissionMode,
          engine.permissionModes.map((mode) => mode.id),
          engine.defaultPermissionMode,
        ) as PluginEnginePermissionModeId)
      : (source.permissionMode === 'bypassPermissions' ? 'bypassPermissions' : 'ask');
  }

  return {
    ok: true,
    config: {
      agentKind: 'acp',
      model,
      effort,
      fastMode,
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
    readLocalPluginHostCatalog?: () => Promise<PluginEngineHostCatalog>;
    readLocalPluginEngines?: (providerId?: string | null, model?: string | null) => readonly PluginEngineView[] | Promise<readonly PluginEngineView[]>;
    readDevicePluginEngines?: (deviceId: string) => Promise<readonly PluginEngineView[]>;
    readLocalPluginEngineSettings?: (provider: { key: string }) => { disabledModels?: readonly string[] };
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
      return { ok: true, agentDeviceId, config: params.source };
    }
    let engines: readonly PluginEngineView[];
    if (agentDeviceId === null) {
      if (!deps.readLocalPluginEngines) {
        if (!locationChanged && !hasOverrides) {
          return { ok: true, agentDeviceId, config: params.source };
        }
        return {
          ok: false,
          errorCode: 'PROVIDER_ROUTE_UNAVAILABLE',
          message: 'plugin engines are unavailable in this host',
        };
      }
      const providerId = (overrides.providerId ?? params.source.providerId)?.trim();
      const { model } = resolvePluginEngineModel(params.source, providerId, overrides.model);
      engines = await deps.readLocalPluginEngines(providerId, model);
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
    const providerId = (overrides.providerId ?? params.source.providerId)?.trim();
    const model = resolvePluginEngineModel(params.source, providerId, overrides.model).model.trim();
    const hostCatalog = agentDeviceId === null && pluginEngineHostProviderIdFromProviderId(providerId)
      && model && model !== PLUGIN_ENGINE_DEFAULT_MODEL
      ? await deps.readLocalPluginHostCatalog?.() : undefined;
    const resolved = resolveSendToSessionPluginEngineConfig({
      hostCatalog,
      validateLocalHostRoutes: true,
      source: params.source,
      overrides,
      engines,
      agentDeviceId,
      locationChanged,
      ...(deps.readLocalPluginEngineSettings
        ? { localPluginEngineSettingsOf: deps.readLocalPluginEngineSettings }
        : {}),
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
