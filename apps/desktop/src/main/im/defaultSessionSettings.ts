import { getImMaker as getMaker, listImProviders, readImDefaults as readImDefaultSettings, readImRuntimePorts } from './shared/runtimePorts.js';
import type { AgentKind, Effort, EngineKind, PermissionMode } from '@cindy/maker-core';
import { resolvedImDefaultFingerprint, usesAutomaticImModel } from '../../shared/imAutomaticModel.js';
import {
  chatEligibleSourcesForModel,
  connectedProvidersForAgent,
  effectiveSourceIdForModel,
  getModel,
  isModelSelectableForNewRoute,
  movedCindyAutoSourceId,
  type ProviderView,
} from '@cindy/model-providers';

import {
  checkModelRoute,
  pickEnabledFallbackModel,
  resolveLenientRoute,
} from '../maker-host/model-route-guard';

import {
  activeImDefaultAgentSettings,
  IM_DEFAULT_EFFORT_OVERRIDES,
  IM_DEFAULT_PLUGIN_ENGINE_SETTINGS,
  IM_DEFAULT_SETTINGS,
  type ImDefaultBuiltinAgentKind,
  type ImDefaultAgentSettings,
  type ImDefaultSettingsChannel,
  type ImDefaultSettings,
  channelEnforcesTurnPolicyForMode,
} from '../../shared/imDefaultSettings.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { createLogger } from '../logger';
import { fingerprintImDefaultSettings, type ImDefaultRoute } from './shared/channelDefaultRoute';
import {
  projectImDefaultSettingsWithPorts,
  resolveImAutomaticDefaultsWithPorts,
} from './defaultSettingsProjectionCore';
import type { ImDefaultResolutionOptions, ImLaneRouteOverride, ImOrchestratorConfig } from './shared/types';
import { makerToDbAgentKind } from '../../shared/agentKindConversion.js';
import { isExhaustedRemoteOpenAiFallback } from '../../shared/providerQuotaSource.js';
import { isBelowReserveUnavailable, isCreditsExcludedFallback, sanitizeLocalCustomModelGroupSelection, type ModelGroupResolveResult } from '../../shared/modelGroups.js';
import { getModelGroupStartBridge } from '../model-groups/startBridge.js';
import { isImDefaultEffort } from '../../shared/imDefaultSettings.js';

const log = createLogger('im:defaults');
const NO_AVAILABLE_CHAT_MODEL = 'im default session has no available chat model; connect or enable a model in settings';

export async function resolveImAutomaticDefaults<T extends ImDefaultSettings>(
  raw: T,
  channel?: ImDefaultSettingsChannel,
  providerSnapshot?: ProviderView[] | null,
  agentKind?: ImDefaultBuiltinAgentKind,
): Promise<T | null> {
  const providers = providerSnapshot === undefined ? await listProvidersForDefaults() : providerSnapshot;
  if (!providers) return null;
  const visibilityOverride = await readImRuntimePorts().prepareModelVisibility();
  return resolveImAutomaticDefaultsWithPorts(raw, channel, {
    providers,
    visibilityOverride,
    capabilitySupported: (agent) => getMaker().getCapabilities(agent).turnPermissionPolicy?.supported.supported === true,
  }, agentKind);
}

export async function projectImDefaultSettings<T extends ImDefaultSettings>(raw: T, channel?: ImDefaultSettingsChannel): Promise<T> {
  const providers = await listProvidersForDefaults();
  return projectImDefaultSettingsWithPorts(raw, channel, {
    providers,
    resolveVisibilityOverride: () => readImRuntimePorts().prepareModelVisibility(),
    capabilitySupported: (agent) => getMaker().getCapabilities(agent).turnPermissionPolicy?.supported.supported === true,
  });
}

export interface ResolvedImSessionDefaults {
  agentDeviceId?: string | null;
  agentKind: EngineKind;
  model: string;
  effort: Effort | '';
  providerId: string | null;
  permissionMode: PermissionMode;
  fastMode: boolean | 'ultrafast';
  fingerprint: string;
  modelGroupStart?: string;
}

export function getImDefaultEffortFor(
  agentKind: AgentKind,
  modelId: string,
  overrides: Readonly<Partial<Record<string, Effort>>> = IM_DEFAULT_EFFORT_OVERRIDES,
): Effort {
  const model = getMaker()
    .getCapabilities(agentKind)
    .availableModels.find((m) => m.id === modelId);
  const override = overrides[modelId];
  if (override && (!model?.efforts.length || model.efforts.includes(override))) {
    return override;
  }
  return model?.defaultEffort ?? model?.efforts[0] ?? 'high';
}

export function applyImRouteOverride<T extends ImDefaultSettings>(
  raw: T,
  override: ImLaneRouteOverride | null | undefined,
): T {
  if (!override) return raw;
  if (override.agentKind === 'acp') {
    const next: T = {
      ...raw,
      agentKind: 'acp',
      agents: {
        ...raw.agents,
        acp: {
          providerId: override.providerId,
          model: override.model,
          effort: override.effort,
          ...(override.agentDeviceId ? { agentDeviceId: override.agentDeviceId } : {}),
        },
      },
    };
    if (override.modelGroup) next.modelGroup = override.modelGroup;
    else delete next.modelGroup;
    return next;
  }
  const next: T = {
    ...raw,
    agentKind: override.agentKind,
    agents: {
      ...raw.agents,
      [override.agentKind]: {
        providerId: override.providerId,
        model: override.model,
        effort: isImDefaultEffort(override.effort) ? override.effort : raw.agents[override.agentKind].effort,
        ...(override.agentDeviceId ? { agentDeviceId: override.agentDeviceId } : {}),
      },
    },
  };
  if (override.modelGroup) next.modelGroup = override.modelGroup;
  else delete next.modelGroup;
  return next;
}

export async function resolveImSessionDefaults(
  config: ImOrchestratorConfig,
  providerSnapshot?: ProviderView[] | null,
  channel?: ImDefaultSettingsChannel,
  routeOverride?: ImLaneRouteOverride | null,
  options?: ImDefaultResolutionOptions,
): Promise<ResolvedImSessionDefaults> {
  let raw = applyImRouteOverride(readImDefaultSettings(channel), routeOverride);
  const groupBridge = raw.modelGroup ? getModelGroupStartBridge() : null;
  let unavailableGroup: ModelGroupResolveResult | undefined;
  if (raw.modelGroup && groupBridge) {
    const keptModelName = activeImDefaultAgentSettings(raw).model || config.defaultModel;
    const rejectPi = Boolean(
      channel && channelEnforcesTurnPolicyForMode(channel, raw.permissionMode ?? config.defaultPermissionMode),
    );
    let missing = false;
    let pendingToken: string | undefined;
    try {
      const materializeGroupRoute = async (
        route: {
          agentKind: 'cc' | 'codex' | 'pi' | 'acp';
          model: string;
          providerId: string;
          effort?: string;
          fastMode?: boolean | 'ultrafast';
          agentDeviceId?: string | null;
        },
        modelGroupStart?: string,
      ): Promise<ResolvedImSessionDefaults> => {
        if (route.agentKind === 'acp') {
          return {
            agentKind: 'acp',
            model: route.model,
            effort: isImDefaultEffort(route.effort) ? route.effort : (raw.agents.acp?.effort ?? ''),
            providerId: route.providerId,
            ...(route.agentDeviceId ? { agentDeviceId: route.agentDeviceId } : {}),
            permissionMode: raw.permissionMode ?? config.defaultPermissionMode,
            fastMode: false,
            fingerprint: fingerprintImDefaultSettings(raw),
            ...(modelGroupStart ? { modelGroupStart } : {}),
          };
        }
        const agentKind: AgentKind = route.agentKind === 'cc' ? 'claude-code' : route.agentKind;
        const providers = providerSnapshot === undefined ? await listProvidersForDefaults() : providerSnapshot;
        const effort = isImDefaultEffort(route.effort)
          ? route.effort
          : resolveEffort(agentKind, route.model, raw.agents[agentKind]?.effort ?? 'high', config.effortOverrides, providers, route.providerId);
        return {
          agentKind,
          model: route.model,
          effort,
          providerId: route.providerId,
          ...(route.agentDeviceId ? { agentDeviceId: route.agentDeviceId } : {}),
          permissionMode: raw.permissionMode ?? config.defaultPermissionMode,
          fastMode: route.fastMode ?? false,
          fingerprint: fingerprintImDefaultSettings(raw),
          ...(modelGroupStart ? { modelGroupStart } : {}),
        };
      };
      if (options?.dryRun) {
        const preview = await groupBridge.resolve({
          selection: { type: 'route', id: raw.modelGroup },
          dryRun: true,
        });
        missing = preview.outcome === 'missing';
        if (preview.outcome === 'unavailable') unavailableGroup = preview;
        if (preview.outcome === 'routed' && !(rejectPi && preview.route.agentKind === 'pi')) {
          return await materializeGroupRoute(preview.route);
        }
      } else {
        const prepared = await groupBridge.prepare(raw.modelGroup, { keptModelName, throwOnResolveError: true });
        missing = !prepared;
        pendingToken = prepared?.token;
        unavailableGroup = prepared?.unavailable;
        const route = prepared?.route;
        if (prepared && route && !(rejectPi && route.agentKind === 'pi')) {
          return await materializeGroupRoute(route, prepared.token);
        }
      }
    } catch (err) {
      if (pendingToken) groupBridge.discard(pendingToken);
      throw err;
    }
    if (pendingToken) groupBridge.discard(pendingToken);
    if (missing && sanitizeLocalCustomModelGroupSelection({ type: 'route', id: raw.modelGroup })) {
      if (routeOverride) return resolveImSessionDefaults(config, providerSnapshot, channel, null, options);
      raw = { ...raw, agentKind: IM_DEFAULT_SETTINGS.agentKind, agents: IM_DEFAULT_SETTINGS.agents, modelGroup: undefined };
    } else if (missing || (unavailableGroup?.outcome === 'unavailable' && !isBelowReserveUnavailable(unavailableGroup)
      && !unavailableGroup.creditsExcludedSources?.length)) {
      throw new Error('IM smart route temporarily unavailable: ' + raw.modelGroup);
    }
  }
  if (options?.newTask && isBelowReserveUnavailable(unavailableGroup)) {
    throw new Error(NO_AVAILABLE_CHAT_MODEL);
  }
  if (raw.agentKind === 'acp') {
    const acp = raw.agents.acp ?? IM_DEFAULT_PLUGIN_ENGINE_SETTINGS;
    if (!pluginEngineKeyFromProviderId(acp.providerId) || !acp.model.trim()) {
      throw new Error('im default plugin engine route is incomplete; reselect a model in settings');
    }
    return {
      ...(acp.agentDeviceId ? { agentDeviceId: acp.agentDeviceId } : {}),
      agentKind: 'acp',
      model: acp.model.trim(),
      effort: acp.effort,
      providerId: acp.providerId,
      permissionMode: raw.permissionMode ?? config.defaultPermissionMode,
      fastMode: false,
      fingerprint: fingerprintImDefaultSettings(raw),
    };
  }
  if (usesAutomaticImModel(raw)) {
    const resolved = await resolveImAutomaticDefaults(raw, channel, providerSnapshot);
    if (!resolved) throw new Error(NO_AVAILABLE_CHAT_MODEL);
    const resolvedSettings = activeImDefaultAgentSettings(resolved);
    if (options?.newTask && !resolvedSettings.agentDeviceId &&
      isCreditsExcludedFallback(unavailableGroup, { providerId: resolvedSettings.providerId })) {
      throw new Error(NO_AVAILABLE_CHAT_MODEL);
    }
    return {
      agentKind: resolved.agentKind,
      ...resolvedSettings,
      permissionMode: raw.permissionMode ?? config.defaultPermissionMode,
      fastMode: false,
      fingerprint: resolvedImDefaultFingerprint(fingerprintImDefaultSettings(raw), resolved),
    };
  }
  const remote = raw.agents[raw.agentKind];
  if (remote.agentDeviceId) {
    const route = { ...remote, agentDeviceId: remote.agentDeviceId, agentKind: raw.agentKind };
    const { model, provider } = await readImRuntimePorts().readRemoteProviderRoute(route);
    if (options?.newTask && isExhaustedRemoteOpenAiFallback(unavailableGroup, provider, { ...route, agentKind: makerToDbAgentKind(route.agentKind) })) {
      throw new Error(NO_AVAILABLE_CHAT_MODEL);
    }
    return {
      ...remote,
      agentKind: raw.agentKind,
      effort: model.efforts.includes(remote.effort) || !model.efforts.length
        ? remote.effort : model.defaultEffort ?? model.efforts[0],
      permissionMode: raw.permissionMode ?? config.defaultPermissionMode,
      fastMode: false,
      fingerprint: fingerprintImDefaultSettings(raw),
    };
  }
  const providers =
    providerSnapshot === undefined ? await listProvidersForDefaults() : providerSnapshot;
  const requestedAgent = raw.agentKind;
  const requestedSettings = raw.agents[requestedAgent];
  const model = pickModel(requestedAgent, requestedSettings, config, providers);
  const agentKind = model.agentKind;
  const agentSettings = raw.agents[agentKind] ?? requestedSettings;
  const providerId = resolveProviderId(
    providers,
    agentKind,
    model.modelId,
    agentSettings.providerId,
  );
  if (options?.newTask && unavailableGroup?.outcome === 'unavailable' && unavailableGroup.creditsExcludedSources) {
    const effectiveProviderId = providerId ?? (providers && effectiveSourceIdForModel(providers, null, model.modelId, agentKind));
    if (isCreditsExcludedFallback(unavailableGroup, { providerId: effectiveProviderId })) {
      throw new Error(NO_AVAILABLE_CHAT_MODEL);
    }
  }
  const effort = resolveEffort(
    agentKind,
    model.modelId,
    agentSettings.effort,
    config.effortOverrides,
    providers,
    providerId,
  );

  return {
    agentKind,
    model: model.modelId,
    effort,
    providerId,
    permissionMode: raw.permissionMode ?? config.defaultPermissionMode,
    fastMode: false,
    fingerprint: fingerprintImDefaultSettings(raw),
  };
}

export function readImDefaultSettingsFingerprint(
  channel?: ImDefaultSettingsChannel,
  routeOverride?: ImLaneRouteOverride | null,
): string {
  return fingerprintImDefaultSettings(applyImRouteOverride(readImDefaultSettings(channel), routeOverride));
}

export function readImRawDefaultRoute(channel?: ImDefaultSettingsChannel): ImDefaultRoute {
  const raw = readImDefaultSettings(channel);
  const settings = activeImDefaultAgentSettings(raw);
  return {
    agentKind: raw.agentKind,
    model: settings.model,
    providerId: settings.providerId?.trim() || null,
    agentDeviceId: settings.agentDeviceId ?? null,
    effort: settings.effort || null,
  };
}

export async function resolveDefaultProviderIdForModel(
  agentKind: AgentKind,
  modelId: string,
  providerId: string | null,
): Promise<string | null> {
  if (!providerId) return null;
  const providers = await listProvidersForDefaults();
  return resolveProviderId(providers, agentKind, modelId, providerId);
}

function pickModel(
  requestedAgent: AgentKind,
  settings: ImDefaultAgentSettings,
  config: ImOrchestratorConfig,
  providers: ProviderView[] | null,
): { agentKind: AgentKind; modelId: string } {
  if (hasModel(requestedAgent, settings.model, providers)) {
    return { agentKind: requestedAgent, modelId: settings.model };
  }

  const systemModel = IM_DEFAULT_SETTINGS.agents[requestedAgent]?.model;
  if (systemModel && hasModel(requestedAgent, systemModel, providers)) {
    log.warn('im default model unavailable; falling back to system model for agent', {
      agentKind: requestedAgent,
      requestedModel: settings.model,
      fallbackModel: systemModel,
    });
    return { agentKind: requestedAgent, modelId: systemModel };
  }

  const firstForRequestedAgent = firstModel(requestedAgent, providers);
  if (firstForRequestedAgent) {
    log.warn('im default model unavailable; falling back to first model for agent', {
      agentKind: requestedAgent,
      requestedModel: settings.model,
      fallbackModel: firstForRequestedAgent,
    });
    return { agentKind: requestedAgent, modelId: firstForRequestedAgent };
  }

  if (hasModel(config.agentKind, config.defaultModel, providers)) {
    log.warn('im default agent has no models; falling back to channel config', {
      requestedAgent,
      fallbackAgent: config.agentKind,
      fallbackModel: config.defaultModel,
    });
    return { agentKind: config.agentKind, modelId: config.defaultModel };
  }

  const systemAgent = IM_DEFAULT_SETTINGS.agentKind;
  const systemFallbackModel = IM_DEFAULT_SETTINGS.agents[systemAgent].model;
  if (providers) {
    const lenient = resolveLenientRoute(providers, systemAgent, systemFallbackModel, null);
    if (!lenient.model) {
      throw new Error(
        'im default session has no enabled chat model (all models disabled in settings)',
      );
    }
    log.warn('im default: all model sources exhausted; using admitted system fallback', {
      requestedAgent,
      channelAgent: config.agentKind,
      channelModel: config.defaultModel,
      fallbackModel: lenient.model,
    });
    return { agentKind: systemAgent, modelId: lenient.model };
  }
  throw new Error(NO_AVAILABLE_CHAT_MODEL);
}

function hasModel(
  agentKind: AgentKind,
  modelId: string,
  providers: ProviderView[] | null,
): boolean {
  if (providers) {
    return chatEligibleSourcesForModel(providers, modelId, agentKind).length > 0;
  }
  return getMaker()
    .getCapabilities(agentKind)
    .availableModels.some((m) => m.id === modelId);
}

function firstModel(agentKind: AgentKind, providers: ProviderView[] | null): string | null {
  if (providers) {
    return pickEnabledFallbackModel(providers, agentKind)?.model ?? null;
  }
  return getMaker().getCapabilities(agentKind).availableModels[0]?.id ?? null;
}

function resolveEffort(
  agentKind: AgentKind,
  modelId: string,
  requested: Effort,
  overrides?: Readonly<Partial<Record<string, Effort>>>,
  providers?: ProviderView[] | null,
  providerId?: string | null,
): Effort {
  const model = findModel(agentKind, modelId, providers, providerId);
  if (!model || model.efforts.length === 0) {
    return requested || 'high';
  }
  if (model.efforts.includes(requested)) {
    return requested;
  }
  const override = overrides?.[modelId] ?? IM_DEFAULT_EFFORT_OVERRIDES[modelId];
  if (override && model.efforts.includes(override)) {
    return override;
  }
  return model.defaultEffort && model.efforts.includes(model.defaultEffort)
    ? model.defaultEffort
    : model.efforts[0];
}

function resolveProviderId(
  providers: ProviderView[] | null,
  agentKind: AgentKind,
  modelId: string,
  providerId: string | null,
): string | null {
  const movedAuto = providers
    ? movedCindyAutoSourceId(providers, { agent: agentKind, model: modelId, providerId })
    : null;
  if (movedAuto) return movedAuto;
  if (!providerId) {
    if (!providers) return null;
    const verdict = checkModelRoute(providers, agentKind, modelId, null);
    if (verdict.kind === 'reroute') {
      log.warn('im default implicit route disabled; rerouting to enabled source', {
        agentKind,
        modelId,
        fallback: verdict.providerId,
      });
      return verdict.providerId;
    }
    return null;
  }
  if (!providers) return providerId;
  const provider = connectedProvidersForAgent(providers, agentKind).find(
    (p) => p.id === providerId,
  );
  const model = provider ? getModel(provider, modelId, agentKind) : undefined;
  if (!provider || !model || model.disabled === true) {
    const fallback = effectiveSourceIdForModel(providers, null, modelId, agentKind);
    log.warn('im default provider unavailable; rerouting to enabled source', {
      agentKind,
      modelId,
      providerId,
      fallback,
    });
    return fallback;
  }
  if (!isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' })) {
    const fallback = effectiveSourceIdForModel(providers, null, modelId, agentKind);
    log.warn('im default provider is non-chat for this model; rerouting to chat-eligible source', {
      agentKind,
      modelId,
      providerId,
      fallback,
    });
    return fallback;
  }
  return providerId;
}

async function listProvidersForDefaults(): Promise<ProviderView[] | null> {
  try {
    return await listImProviders();
  } catch (err) {
    log.warn('im default provider catalog unavailable; falling back to maker capabilities', {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

function findModel(
  agentKind: AgentKind,
  modelId: string,
  providers: ProviderView[] | null | undefined,
  providerId?: string | null,
) {
  if (providers) {
    if (providerId) {
      const provider = providers.find((p) => p.id === providerId);
      const model = provider ? getModel(provider, modelId, agentKind) : undefined;
      if (model) return model;
    }
    for (const provider of connectedProvidersForAgent(providers, agentKind)) {
      const model = getModel(provider, modelId, agentKind);
      if (
        model &&
        isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' })
      )
        return model;
    }
  }
  return getMaker()
    .getCapabilities(agentKind)
    .availableModels.find((m) => m.id === modelId);
}
