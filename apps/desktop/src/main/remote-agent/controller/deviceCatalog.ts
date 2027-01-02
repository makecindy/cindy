import { CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2, readProviderMetadataContinuity, readProviderShareGroupSize, scrubSharedProvider } from '@cindy/device-link';
import { effectiveSourceIdForModel, getModel, isModelSelectableForNewRoute, isModelVisible, remoteInvocationModels, type ProviderView, type AgentKind } from '@cindy/model-providers';

import { remoteProviderDisableKey, isProviderDisabled, type ModelDisableOverrides } from '@cindy/model-providers';
import { rememberDeviceProviders } from '../../maker-host/device-provider-facts.js';
import { readModelDisableOverrides } from '../../maker-host/model-disable-store.js';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare.js';
import { resolveRemoteContextWindow } from '../../../shared/sessionContextWindow.js';

import type { ProviderMetadataReadOptions } from '../../device-link/providerMetadataContinuity.js';

type RemoteInvoke = (
  deviceId: string,
  channel: string,
  args: unknown[],
  options?: ProviderMetadataReadOptions & { liveProviderMetadata?: true; preSend?: () => void },
) => Promise<{ ok: boolean; result?: unknown; error?: { code?: string; message?: string } }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isModel(value: unknown): boolean {
  return isRecord(value) && typeof value.id === 'string' && value.id.length > 0;
}

export function parseDeviceProviderViews(value: unknown): ProviderView[] {
  if (!isRecord(value) || !Array.isArray(value.providers)) throw new Error('Invalid provider list response');
  return value.providers.flatMap((item): ProviderView[] => {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id || typeof item.name !== 'string') return [];
    if (!Array.isArray(item.agents) || !item.agents.every((agent) => typeof agent === 'string')) return [];
    if (typeof item.connected !== 'boolean' || !isRecord(item.models)) return [];
    const models: Record<string, unknown[]> = {};
    for (const [agent, entries] of Object.entries(item.models)) {
      if (!Array.isArray(entries)) return [];
      models[agent] = entries.filter(isModel).map((entry) => ({
        efforts: [],
        defaultEffort: null,
        ...(entry as Record<string, unknown>),
      }));
    }
    const routing: Record<string, unknown> = isRecord(item.routing) ? { ...item.routing } : {};
    for (const agent of item.agents as string[]) {
      if (routing[agent] === undefined) routing[agent] = {};
    }
    return [{ ...item, models, routing } as unknown as ProviderView];
  });
}

export interface DeviceProviderCatalogRead {
  views: ProviderView[];
  stale: boolean;
  remainingMs?: number;
  sourceStatusViews?: readonly ProviderView[];
}

export async function readDeviceProviderCatalog(
  invoke: RemoteInvoke,
  deviceId: string,
  options: {
    sourceStatus?: boolean; visibleOnly?: boolean; groupMember?: boolean; live?: boolean; ownFreshness?: boolean; waitForRefresh?: true; preSend?: () => void;
    readDisableOverrides?: () => ModelDisableOverrides;
  } = {},
): Promise<DeviceProviderCatalogRead> {
  const args = [
    { capabilities: [CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2] },
  ];
  const invokeOptions: NonNullable<Parameters<RemoteInvoke>[3]> = {
    ...(options.waitForRefresh ? { waitForRefresh: true } : {}),
    ...(options.live ? { liveProviderMetadata: true } : options.ownFreshness ? { ownFreshness: true } : {}),
    ...(options.preSend ? { preSend: options.preSend } : {}),
  };
  const result = Object.keys(invokeOptions).length > 0
    ? await invoke(deviceId, 'maker:provider:list', args, invokeOptions)
    : await invoke(deviceId, 'maker:provider:list', args);
  if (!result.ok) {
    throw Object.assign(new Error(result.error?.message ?? 'provider list unavailable'), { code: result.error?.code });
  }
  const continuity = readProviderMetadataContinuity(result.result);
  const stale = continuity?.stale === true;
  const remainingMs = continuity?.remainingMs;
  const rawViews = parseDeviceProviderViews(result.result);
  rememberDeviceProviders(deviceId, rawViews);
  const offered = rawViews.filter((view) => view.remoteInvocationEnabled === true).map(remoteInvocationModels);
  const access = isProviderShareAgentDeviceId(deviceId) ? undefined
    : (options.readDisableOverrides ?? readModelDisableOverrides)();
  const providers = isProviderShareAgentDeviceId(deviceId) && !options.groupMember
    ? offered.map(scrubSharedProvider)
    : offered.map(provider => isProviderDisabled(access, remoteProviderDisableKey(deviceId, provider.id))
      ? { ...provider, suspended: true } : provider);
  if (!options.visibleOnly) return { views: providers, stale,
    ...(options.sourceStatus && !stale && !isProviderShareAgentDeviceId(deviceId) ? { sourceStatusViews: rawViews } : {}),
    ...(remainingMs !== undefined ? { remainingMs } : {}) };
  const visibility = isRecord(result.result) && isRecord(result.result.modelVisibilityOverrides)
    ? result.result.modelVisibilityOverrides : {};
  return { views: providers.map((provider) => ({ ...provider, models: {
    ...provider.models,
    ...Object.fromEntries(provider.agents.map((agent) => [agent,
      (provider.models[agent] ?? []).filter((model) => {
        const override = visibility[`${agent}:${provider.id}:${model.id}`];
        return isModelVisible(typeof override === 'boolean' ? override : undefined, model.defaultEnabled);
      }).map((model) => ({ ...model, defaultEnabled: true }))])),
  } })), stale, ...(remainingMs !== undefined ? { remainingMs } : {}) };
}

export async function readDeviceProviderViews(
  invoke: RemoteInvoke,
  deviceId: string,
  options: { visibleOnly?: boolean; groupMember?: boolean; live?: boolean; ownFreshness?: boolean } = {},
): Promise<ProviderView[]> {
  return (await readDeviceProviderCatalog(invoke, deviceId, options)).views;
}

export function resolveDeviceHandoffWindow(
  catalog: DeviceProviderCatalogRead,
  deviceId: string,
  agentKind: AgentKind,
  model: string,
  providerId: string | null,
  workingBudget?: number | null,
): number | null {
  if (catalog.stale) return null;
  const providers = catalog.views;
  const selected = providerId ?? effectiveSourceIdForModel(providers, null, model, agentKind);
  const provider = providers.find(view => view.id === selected);
  if (!provider || (isProviderShareAgentDeviceId(deviceId) && readProviderShareGroupSize(provider) !== null)) return null;
  return resolveRemoteContextWindow({
    catalog: { providers },
    agent: agentKind,
    providerId: provider.id,
    modelId: model,
    workingBudget,
    isProviderShare: isProviderShareAgentDeviceId(deviceId),
  });
}

interface RemoteProviderRoute {
  agentDeviceId: string;
  agentKind: AgentKind;
  providerId: string | null;
  model: string;
}

export function resolveRemoteProviderRoute(route: RemoteProviderRoute, catalog: DeviceProviderCatalogRead) {
  const providers = catalog.views;
  const providerId = route.providerId ?? effectiveSourceIdForModel(providers, null, route.model, route.agentKind);
  const provider = providers.find((p) => p.id === providerId && p.connected && !p.suspended && p.agents.includes(route.agentKind));
  const model = provider && getModel(provider, route.model, route.agentKind);
  if (!provider || !model || !isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' })) {
    throw new Error('[REMOTE_AGENT_UNAVAILABLE] Selected remote provider or model is unavailable.');
  }
  return {
    provider, model,
    verifiedContextWindow: resolveDeviceHandoffWindow(catalog, route.agentDeviceId, route.agentKind, route.model, providerId),
    resolveHandoffWindow: (workingBudget?: number | null) =>
      resolveDeviceHandoffWindow(catalog, route.agentDeviceId, route.agentKind, route.model, provider.id, workingBudget),
  };
}

export async function readRemoteProviderRoute(route: RemoteProviderRoute, invoke: RemoteInvoke) {
  return resolveRemoteProviderRoute(route, await readDeviceProviderCatalog(invoke, route.agentDeviceId));
}
