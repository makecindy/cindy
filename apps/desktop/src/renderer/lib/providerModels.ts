import {
  findCatalogModel,
  isModelSelectableForNewRoute,
  isModelVisible,
  isLocalOnlyProviderForAgent,
  providerOffersModel,
  providersForAgent,
  sessionModelSupportsFastMode,
  type AgentKind,
  type CatalogModel,
  type ProviderView,
} from '@cindy/model-providers';

import type { AgentCapabilities, ModelDescriptor } from '@/hooks/useAgentCapabilities';
import { isSubscriptionDirectModel } from '../../shared/subscriptionModels';
import { findContextWindowModels, resolveConfiguredContextWindowValue } from '../../shared/sessionContextWindow';

export function resolveProviderModelContextWindow(params: {
  providers: ProviderView[];
  providerId: string;
  modelId: string;
  agentKind: AgentKind;
  sessionBudget?: number | null;
  modelLimit?: number | null;
  effectiveWindow?: boolean;
}): number | undefined {
  const { providers, providerId, modelId, agentKind, sessionBudget, modelLimit, effectiveWindow } = params;
  const provider = providersForAgent(providers, agentKind).find((entry) => entry.id === providerId);
  const model = findCatalogModel(provider, modelId, agentKind);
  if (effectiveWindow === false) return model?.contextWindow;
  const rows = providers
    .filter((entry) => entry.id === providerId && entry.routing?.[agentKind]?.disabled !== true)
    .flatMap((entry) => findContextWindowModels(entry, agentKind, modelId));
  const resolvedModelLimit = modelLimit !== undefined ? modelLimit : rows[0]?.contextWindowOverride;
  const configured = resolveConfiguredContextWindowValue({
    catalog: { providers },
    agent: agentKind,
    sourceProviderId: providerId,
    modelId,
    sessionBudget,
    modelLimit: resolvedModelLimit,
  });
  if (agentKind === 'pi') return configured ?? model?.contextWindow;
  return configured ?? undefined;
}

export function resolveProviderModelEfforts(params: {
  providers: ProviderView[];
  providerId: string;
  modelId: string;
  agentKind: AgentKind;
}): Pick<ModelDescriptor, 'efforts' | 'defaultEffort'> | null {
  const { providers, providerId, modelId, agentKind } = params;
  const provider = providersForAgent(providers, agentKind).find((entry) => entry.id === providerId);
  const model = findCatalogModel(provider, modelId, agentKind);
  if (!model) return null;
  return { efforts: model.efforts, defaultEffort: model.defaultEffort };
}

function toDescriptor(m: CatalogModel): ModelDescriptor {
  const d: ModelDescriptor = {
    id: m.id,
    displayName: m.name,
    contextWindow: m.contextWindow,
    efforts: m.efforts,
    defaultEffort: m.defaultEffort,
  };
  if (m.description !== undefined) d.description = m.description;
  if (m.effortDisplayNames !== undefined) d.effortDisplayNames = m.effortDisplayNames;
  if (m.supportsFastMode !== undefined) d.supportsFastMode = m.supportsFastMode;
  if (m.mode !== undefined) d.mode = m.mode;
  return d;
}

export function resolveFastSupported(params: {
  deviceId: string | undefined;
  deviceProviders: ProviderView[];
  localProviders: ProviderView[];
  capabilities: AgentCapabilities | null;
  providerId: string | null | undefined;
  modelId: string;
  agentKind: AgentKind | null;
  fastMode?: boolean | 'ultrafast';
}): boolean {
  const { deviceId, deviceProviders, localProviders, capabilities, providerId, modelId, agentKind } =
    params;
  if (!agentKind) return false;
  if (!capabilities?.hasFastMode) return false;

  const effectiveProviders = deviceId ? deviceProviders : localProviders;

  if (params.fastMode === 'ultrafast') {
    const provider = effectiveProviders.find((entry) => entry.id === providerId);
    const model = agentKind === 'codex' ? findCatalogModel(provider, modelId, agentKind) : undefined;
    return model?.supportsUltrafastMode === true &&
      sessionModelSupportsFastMode(effectiveProviders, providerId ?? null, modelId, agentKind);
  }

  if (deviceId && effectiveProviders.length === 0) {
    return !!capabilities.availableModels.find((m) => m.id === modelId)?.supportsFastMode;
  }

  return sessionModelSupportsFastMode(effectiveProviders, providerId ?? null, modelId, agentKind);
}

export function providerMonogram(name: string): string {
  const ch = Array.from(name.trim())[0] ?? '?';
  return ch.toUpperCase();
}

export function isDeviceModelVisible(
  overrides: Record<string, boolean> | undefined,
  agent: AgentKind,
  providerId: string,
  model: Pick<CatalogModel, 'id' | 'defaultEnabled'>,
): boolean {
  if (overrides === undefined) return true;
  return isModelVisible(
    overrides[`${agent}:${providerId}:${model.id}`],
    model.defaultEnabled,
  );
}

export { isLocalOnlyProviderForAgent } from '@cindy/model-providers';

export function filterChatBridgedCodexProviders(
  providers: ProviderView[],
  agent: AgentKind,
  exclude: boolean,
): ProviderView[] {
  return exclude
    ? providers.filter((provider) => !isLocalOnlyProviderForAgent(provider, agent))
    : providers;
}

export function deriveModelsFromProviders(
  providers: ProviderView[],
  agent: AgentKind,
  opts?: {
    excludeProvider?: (provider: ProviderView) => boolean;
    admissionFiltered?: boolean;
  },
): ModelDescriptor[] {
  const seen = new Set<string>();
  const out: ModelDescriptor[] = [];
  for (const provider of providersForAgent(providers, agent)) {
    if (opts?.excludeProvider?.(provider)) continue;
    if (opts?.admissionFiltered && provider.suspended) continue;
    for (const m of provider.models[agent] ?? []) {
      if (
        opts?.admissionFiltered &&
        !isModelSelectableForNewRoute(m, { userProvider: provider.source === 'user' })
      ) {
        continue;
      }
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      out.push(toDescriptor(m));
    }
  }
  return out;
}

export function selectVisibleModels(params: {
  agentKind: AgentKind | null;
  deviceId: string | undefined;
  providers: ProviderView[];
  deviceCcModels: ModelDescriptor[];
  deviceCodexModels: ModelDescriptor[];
  devicePiModels?: ModelDescriptor[];
  excludeSubscriptionDirect?: boolean;
  excludeChatBridgedCodex?: boolean;
}): ModelDescriptor[] {
  const {
    agentKind,
    deviceId,
    providers,
    deviceCcModels,
    deviceCodexModels,
    devicePiModels = [],
    excludeSubscriptionDirect,
    excludeChatBridgedCodex,
  } = params;
  const pass = (list: ModelDescriptor[]): ModelDescriptor[] => list;
  const deriveOpts = (agent: AgentKind) => excludeChatBridgedCodex
    ? { excludeProvider: (provider: ProviderView) => isLocalOnlyProviderForAgent(provider, agent) }
    : undefined;
  const cc = pass(deviceId ? deviceCcModels : deriveModelsFromProviders(providers, 'claude-code', deriveOpts('claude-code')));
  const codex = pass(deviceId ? deviceCodexModels : deriveModelsFromProviders(providers, 'codex', deriveOpts('codex')));
  const pi = pass(deviceId ? devicePiModels : deriveModelsFromProviders(providers, 'pi', deriveOpts('pi')))
    .filter((model) => !(
      excludeSubscriptionDirect === true &&
      agentKind === 'pi' &&
      model.id.startsWith('chatgpt/') &&
      model.id.endsWith('[1m]')
    ));
  if (agentKind === 'claude-code') return cc;
  if (agentKind === 'codex') return codex;
  if (agentKind === 'pi') return pi;
  const merged = [...cc];
  const seen = new Set(merged.map((m) => m.id));
  for (const list of [codex, pi]) {
    for (const m of list) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      merged.push(m);
    }
  }
  return merged;
}

export function resolveVisibleModelAgentKind(params: {
  modelId: string;
  agentKind: AgentKind | null;
  ccModels: ModelDescriptor[];
  codexModels: ModelDescriptor[];
  piModels?: ModelDescriptor[];
  providers: ProviderView[];
}): AgentKind | null {
  const { modelId, agentKind, ccModels, codexModels, piModels = [], providers } = params;
  if (agentKind) return agentKind;
  if (ccModels.some((model) => model.id === modelId)) return 'claude-code';
  if (codexModels.some((model) => model.id === modelId)) return 'codex';
  if (piModels.some((model) => model.id === modelId)) return 'pi';
  if (providers.some((provider) => providerOffersModel(provider, modelId, 'claude-code'))) {
    return 'claude-code';
  }
  if (providers.some((provider) => providerOffersModel(provider, modelId, 'codex'))) {
    return 'codex';
  }
  if (providers.some((provider) => providerOffersModel(provider, modelId, 'pi'))) {
    return 'pi';
  }
  return null;
}
