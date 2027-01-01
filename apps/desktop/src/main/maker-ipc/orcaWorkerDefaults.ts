import type { AgentKind, EngineKind } from '@cindy/maker-core';
import type { OrcaRemoteWorkerDefault } from '@cindy/maker-shared/orca-team';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  findPluginEngineCatalogModel,
  isPluginEngineEffort,
  isPluginEngineSelectable,
  pluginEngineCatalogCandidateFromView,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
  resolveInheritedPluginEngineSelection,
} from '../../shared/pluginEngines.js';
import { resolveHostRoutedEngineModel } from './pluginEngineHostCatalog.js';
import type { WorkerCreationSelection } from '../../shared/workerCreationSelection';
import { revokedWorkerModelAccess } from './orcaServiceFailure.js';
import type {
  OrcaLeadSessionSnapshot,
  OrcaWorkerCreateParams,
  OrcaWorkerCreationDeps,
  OrcaWorkerCreationResult,
  OrcaWorkerProviderRoutingContext,
} from './orcaWorkerCreationService';

export type OrcaWorkerCreateRequest = Omit<OrcaWorkerCreateParams, 'agent'> & {
  agent?: EngineKind;
  useCreationPrefs?: boolean;
};
export interface WorkerDefaultsResolution {
  source: 'memory' | 'original-policy' | 'explicit' | 'remote-default';
  fallbackReason?: string;
}

type Resolution =
  | {
      ok: true;
      params: OrcaWorkerCreateParams;
      defaults: WorkerDefaultsResolution;
      routing?: OrcaWorkerProviderRoutingContext;
    }
  | Extract<OrcaWorkerCreationResult, { ok: false }>;
const agents: AgentKind[] = ['claude-code', 'codex', 'pi'];
const invalid = (message: string): Resolution => ({
  ok: false,
  errorCode: 'INVALID_PARAMS',
  message,
});

function isLocalAgentDeviceRequest(
  requestedAgentDeviceId: string | null | undefined,
  leadAgentDeviceId: string | null | undefined,
  isSelfDeviceId: ((deviceId: string) => boolean) | undefined,
): boolean {
  const isLocalId = (value: string | null | undefined) =>
    !value || value === 'local' || Boolean(isSelfDeviceId?.(value));
  if (requestedAgentDeviceId === undefined) return isLocalId(leadAgentDeviceId);
  return isLocalId(requestedAgentDeviceId);
}

async function tryInheritLeadAcpWorker(
  input: OrcaWorkerCreateRequest,
  lead: OrcaLeadSessionSnapshot,
  deps: Pick<
    OrcaWorkerCreationDeps,
    | 'isSelfDeviceId'
    | 'admitPluginEngineWorker'
    | 'readLocalPluginEngines'
    | 'readLocalPluginHostCatalog'
    | 'readRemotePluginEngineSupport'
  >,
): Promise<Resolution | null> {
  if (
    lead.agentKind !== 'acp'
    || lead.remoteHostId
    || !pluginEngineKeyFromProviderId(lead.providerId)
    || input.agent !== undefined
    || input.providerId !== undefined
    || input.modelGroup !== undefined
    || input.botId !== undefined
  ) {
    return null;
  }
  const leadProviderId = lead.providerId!.trim();
  const leadEffort = lead.pluginEffort || lead.effort || undefined;

  if (input.executionDeviceId !== undefined) {
    if (input.model !== undefined || input.agentDeviceId !== undefined || !deps.readRemotePluginEngineSupport) {
      return null;
    }
    const support = await deps.readRemotePluginEngineSupport(input.executionDeviceId).catch(() => null);
    if (!support?.supportsPluginEngines || !support.pluginEngines?.length) return null;
    const resolved = resolveInheritedPluginEngineSelection({
      callerProviderId: leadProviderId,
      callerModel: lead.model,
      callerEffort: leadEffort,
      requestedEffort: input.effort,
      requestedFast: input.fast,
      requireSupportedEffort: true,
      requireSupportedFast: true,
      candidates: support.pluginEngines,
      allowFallbackKey: true,
    });
    if (!resolved || resolved.providerId.length > 200 || resolved.model.length > 200) return null;
    return {
      ok: true,
      params: {
        ...input,
        agent: 'acp',
        providerId: resolved.providerId,
        model: resolved.model,
        ...(resolved.effort ? { effort: resolved.effort as OrcaWorkerCreateParams['effort'] } : {}),
      },
      defaults: { source: 'original-policy' },
    };
  }

  if (
    !deps.admitPluginEngineWorker
    || !isLocalAgentDeviceRequest(input.agentDeviceId, lead.agentDeviceId, deps.isSelfDeviceId)
  ) {
    return null;
  }

  const hostProviderId = pluginEngineHostProviderIdFromProviderId(leadProviderId);
  if (hostProviderId) {
    const leadModel = lead.model?.trim() || '';
    const requestedModel = input.model?.trim();
    const targetModel = requestedModel ?? leadModel;
    if (!targetModel || targetModel === PLUGIN_ENGINE_DEFAULT_MODEL) return null;
    if (!deps.readLocalPluginEngines || !deps.readLocalPluginHostCatalog) return null;
    const [views, hostCatalog] = await Promise.all([
      Promise.resolve(deps.readLocalPluginEngines(leadProviderId, targetModel)).catch(() => null),
      deps.readLocalPluginHostCatalog().catch(() => null),
    ]);
    if (!views?.length || !hostCatalog) return null;
    const engineKey = pluginEngineKeyFromProviderId(leadProviderId);
    const engine = views.find((item) => item.key === engineKey);
    if (!engine || !isPluginEngineSelectable(engine)) return null;
    const routedModel = resolveHostRoutedEngineModel(engine, hostCatalog, hostProviderId, targetModel);
    if (!routedModel) return null;
    if (input.model === undefined && input.fast !== undefined && input.fast !== false) return null;
    let selectedEffort: OrcaWorkerCreateParams['effort'];
    if (input.effort !== undefined) {
      if (!isPluginEngineEffort(input.effort) || !routedModel.efforts.includes(input.effort)) {
        return input.model !== undefined
          ? invalid(
              `effort "${input.effort}" not supported by model "${routedModel.id}". valid: ${routedModel.efforts.join(', ') || 'none'}`,
            )
          : null;
      }
      selectedEffort = input.effort;
    } else if (
      routedModel.id === leadModel
      && isPluginEngineEffort(leadEffort)
      && routedModel.efforts.includes(leadEffort)
    ) {
      selectedEffort = leadEffort;
    } else if (routedModel.defaultEffort) {
      selectedEffort = routedModel.defaultEffort;
    }
    return {
      ok: true,
      params: {
        ...input,
        agent: 'acp',
        providerId: leadProviderId,
        model: routedModel.id,
        ...(selectedEffort ? { effort: selectedEffort } : {}),
      },
      defaults: { source: 'original-policy' },
    };
  }

  if (!deps.readLocalPluginEngines) return null;
  const views = await Promise.resolve(deps.readLocalPluginEngines(leadProviderId, input.model ?? lead.model)).catch(() => null);
  if (!views?.length) return null;
  const candidates = views.map(pluginEngineCatalogCandidateFromView);
  const resolved = resolveInheritedPluginEngineSelection({
    callerProviderId: leadProviderId,
    callerModel: lead.model,
    callerEffort: leadEffort,
    requestedModel: input.model,
    requestedEffort: input.effort,
    requestedFast: input.fast,
    requireSupportedEffort: input.model === undefined,
    requireSupportedFast: input.model === undefined,
    candidates,
    allowFallbackKey: false,
  });
  if (!resolved) return null;
  if (input.model !== undefined && input.effort !== undefined) {
    const matchedEngine = candidates.find((candidate) => candidate.providerId === resolved.providerId);
    const matchedModel = matchedEngine ? findPluginEngineCatalogModel(matchedEngine.models, resolved.model) : undefined;
    const offeredEfforts = (matchedModel?.efforts ?? []).filter(isPluginEngineEffort);
    if (!isPluginEngineEffort(input.effort) || !offeredEfforts.includes(input.effort)) {
      return invalid(
        `effort "${input.effort}" not supported by model "${resolved.model}". valid: ${offeredEfforts.join(', ') || 'none'}`,
      );
    }
  }
  return {
    ok: true,
    params: {
      ...input,
      agent: 'acp',
      providerId: resolved.providerId,
      model: resolved.model,
      ...(resolved.effort ? { effort: resolved.effort as OrcaWorkerCreateParams['effort'] } : {}),
    },
    defaults: { source: 'original-policy' },
  };
}

export async function resolveWorkerCreationDefaults(
  input: OrcaWorkerCreateRequest,
  lead: OrcaLeadSessionSnapshot,
  deps: Pick<
    OrcaWorkerCreationDeps,
    | 'getCreationSelection'
    | 'getProviderRoutingContext'
    | 'getAvailableModels'
    | 'isSelfDeviceId'
    | 'admitPluginEngineWorker'
    | 'readLocalPluginEngines'
    | 'readLocalPluginHostCatalog'
    | 'readRemotePluginEngineSupport'
  >,
  remoteDefault?: OrcaRemoteWorkerDefault,
): Promise<Resolution> {
  const inheritedAcp = await tryInheritLeadAcpWorker(input, lead, deps);
  if (inheritedAcp) return inheritedAcp;
  if (remoteDefault && input.useCreationPrefs && input.executionDeviceId && !lead.remoteHostId
    && !input.botId && !input.modelGroup && !input.agentDeviceId && !input.providerId
    && (!input.agent || input.agent === remoteDefault.agent)
    && (!input.model || input.model === remoteDefault.model)
    && (!input.model || !input.agent || (input.effort === undefined && remoteDefault.effort))) {
    return {
      ok: true,
      params: { ...input, ...remoteDefault, effort: input.effort ?? remoteDefault.effort },
      defaults: { source: 'remote-default' },
    };
  }
  const original: WorkerDefaultsResolution = {
    source: input.agent !== undefined && input.model !== undefined ? 'explicit' : 'original-policy',
  };
  const explicitRoute = input.agentDeviceId !== undefined || input.providerId !== undefined;
  const remembered =
    input.useCreationPrefs &&
    !explicitRoute &&
    !lead.remoteHostId &&
    input.executionDeviceId === undefined
      ? deps.getCreationSelection?.()
      : null;
  if (!remembered)
    return input.agent
      ? { ok: true, params: { ...input, agent: input.agent }, defaults: original }
      : invalid(
          'Specify agent: no applicable manually submitted Worker model selection is available.',
        );

  const location = (id: string | null | undefined) =>
    id && !deps.isSelfDeviceId?.(id) ? id : null;
  const rememberedLocation = location(remembered.agentDeviceId);
  const catalogs = new Map<string, Promise<OrcaWorkerProviderRoutingContext>>();
  const catalog = (agent: AgentKind, device: string | null) => {
    const key = JSON.stringify([agent, device]);
    let read = catalogs.get(key);
    if (!read) {
      read = deps.getProviderRoutingContext(agent, null, device);
      catalogs.set(key, read);
    }
    return read;
  };
  const infer = async (device: string | null): Promise<AgentKind[]> => {
    const matches: AgentKind[] = [];
    for (const agent of agents) {
      const route = await catalog(agent, device);
      const models = route.remoteCodexModels ?? deps.getAvailableModels(agent);
      if (
        models.some((model) => model.id === input.model) &&
        route.availability[agent].some(
          (provider) =>
            provider.models.includes(input.model!) &&
            (!input.providerId || provider.id === input.providerId),
        )
      )
        matches.push(agent);
    }
    return matches;
  };
  let agent = input.agent;
  const mayRemember =
    !(input.agent !== undefined && input.model !== undefined) &&
    (input.agent === undefined || input.agent === remembered.agent) &&
    (input.model === undefined || input.model === remembered.model);
  let fallbackReason: string | undefined;
  let savedRouting: OrcaWorkerProviderRoutingContext | undefined;
  let savedProvider: string | null = remembered.providerId;
  if (mayRemember) {
    try {
      savedRouting = await catalog(remembered.agent, rememberedLocation);
      const providers = savedRouting.availability[remembered.agent];
      const models = savedRouting.remoteCodexModels ?? deps.getAvailableModels(remembered.agent);
      savedProvider ??= savedRouting.resolveDefaultProviderIdForModel(
        remembered.agent,
        remembered.model,
      );
      const provider = providers.find((item) => item.id === savedProvider);
      const model = models.find((item) => item.id === remembered.model);
      if (!model) fallbackReason = 'the model is no longer available';
      else if (!provider) fallbackReason = 'the provider is disconnected or unavailable';
      else if (!provider.models.includes(remembered.model))
        fallbackReason = 'the provider no longer offers this model';
      else {
        const tuning = provider.effortMetaByModel?.[remembered.model] ?? model;
        if (
          input.effort === undefined &&
          remembered.effort !== '' &&
          !tuning.effortsUnknown &&
          !(tuning.efforts ?? []).includes(remembered.effort)
        )
          fallbackReason = 'the saved reasoning effort is no longer available';
        else if (
          input.fast === undefined &&
          remembered.fast &&
          remembered.agent !== 'claude-code' &&
          !(remembered.fast === 'ultrafast'
            ? provider.ultrafastModels?.includes(remembered.model)
            : (provider.fastModels?.includes(remembered.model) ?? model.supportsFastMode))
        )
          fallbackReason = 'the saved Fast mode is no longer available';
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      fallbackReason = message.includes('REMOTE_AGENT_SHARE_PAUSED')
        ? 'the shared provider is paused'
        : message.includes('REMOTE_AGENT_SHARE_REMOVED')
          ? 'the shared provider was removed'
          : message.includes('REMOTE_AGENT_SHARE_LEGACY_DISABLED')
            ? 'encrypted-only connections block this older shared provider'
          : rememberedLocation?.startsWith('share:')
            ? 'the shared provider is unavailable'
            : !rememberedLocation
              ? 'the provider catalog is unavailable'
              : revokedWorkerModelAccess(error)
                ? 'the model computer revoked access from the task computer'
                : 'the Agent computer is offline or unreachable';
    }
    if (fallbackReason) {
      fallbackReason = `Saved route (${describeSelection(remembered)}) is unavailable: ${fallbackReason}.`;
      if (!input.agent && !input.model)
        return invalid(`${fallbackReason} Specify agent and retry.`);
    }
  }
  if (!agent && mayRemember && !fallbackReason) agent = remembered.agent;
  if (!agent && input.model) {
    try {
      const device =
        !fallbackReason && mayRemember
          ? rememberedLocation
          : location(input.agentDeviceId === undefined ? lead.agentDeviceId : input.agentDeviceId);
      const candidates = await infer(device);
      agent =
        candidates.length === 1
          ? candidates[0]
          : !fallbackReason && candidates.includes(remembered.agent)
            ? remembered.agent
            : undefined;
      if (!agent)
        return invalid(
          `${fallbackReason ? `${fallbackReason} ` : ''}Model is unavailable or belongs to multiple agents; specify agent and retry.`,
        );
    } catch {
      return invalid(
        `${fallbackReason ? `${fallbackReason} ` : ''}Cannot infer agent from the current catalog; specify agent and retry.`,
      );
    }
  }
  if (!fallbackReason && mayRemember && (!agent || agent === remembered.agent)) {
    return {
      ok: true,
      params: {
        ...input,
        agent: remembered.agent,
        model: remembered.model,
        providerId: savedProvider,
        agentDeviceId: rememberedLocation,
        effort: input.effort ?? ((remembered.effort || undefined) as OrcaWorkerCreateParams['effort']),
        fast: input.fast ?? remembered.fast,
      },
      defaults: { source: 'memory' },
      routing: savedRouting,
    };
  }
  if (!agent)
    return invalid(
      'Specify agent and retry; explicit provider or location does not select an agent.',
    );
  return {
    ok: true,
    params: { ...input, agent },
    defaults: {
      ...original,
      ...(fallbackReason
        ? {
            source: 'original-policy',
            fallbackReason: `${fallbackReason} Used the original defaults policy.`,
          }
        : {}),
    },
  };
}

function describeSelection(selection: WorkerCreationSelection): string {
  const device =
    selection.agentDeviceId === null
      ? 'this computer'
      : selection.agentDeviceId.startsWith('share:')
        ? 'shared provider'
        : 'another computer';
  return `${selection.agent}, ${selection.model}, ${device}`;
}
