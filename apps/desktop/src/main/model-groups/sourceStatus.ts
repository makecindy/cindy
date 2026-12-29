import { findCatalogModel, isModelDisabled, isProviderDisabled, remoteProviderDisableKey, type ModelDisableOverrides, type ProviderView } from '@cindy/model-providers';
import type { ModelGroupAgentKind } from '../../shared/modelGroups.js';
import {
  isHostModelXaiSubscription,
  isPluginEngineModelDisabled,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
  pluginEngineProviderId,
  resolveHostRoutedPluginProviderModel,
  stripHostRoutedModelPrefix,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';

export type ModelGroupPluginSourceView = Pick<PluginEngineView, 'providerId' | 'name' | 'suspended' | 'models' | 'disabledModels' | 'defaultModelAllowed'
  | 'hostModelRouting' | 'byokModelRelay' | 'boundByokModels'>;

export interface ModelGroupSourceIdentity {
  agentKind: ModelGroupAgentKind;
  providerId: string;
  model: string;
  agentDeviceId?: string | null;
}

export type ModelGroupSourceStatus =
  | { kind: 'unknown' | 'normal' }
  | { kind: 'disabled'; reason: 'suspended' | 'removed' | 'model-disabled'; sourceName: string; modelName?: string };

export type ModelGroupSourceStatusQuery = (source: ModelGroupSourceIdentity) => ModelGroupSourceStatus;

let deletedCustomProviders = { scope: '', version: 0, entries: new Map<string, { name: string; agents: readonly string[]; version: number }>() };

export function recordModelGroupCustomProviderDeletion(
  scope: string,
  providerId: string,
  name: string,
  agents: readonly string[],
): void {
  if (deletedCustomProviders.scope !== scope) deletedCustomProviders = { scope, version: 0, entries: new Map() };
  const version = ++deletedCustomProviders.version;
  deletedCustomProviders.entries.set(providerId, { name, agents, version });
}

export function clearModelGroupCustomProviderDeletion(scope: string, providerId: string): void {
  if (deletedCustomProviders.scope === scope) deletedCustomProviders.entries.delete(providerId);
}

export function modelGroupCustomProviderDeletionVersion(scope: string): number {
  return deletedCustomProviders.scope === scope ? deletedCustomProviders.version : 0;
}

export function readModelGroupCustomProviderDeletions(
  scope: string,
  snapshot?: { views: readonly ProviderView[]; deletionVersion: number },
) {
  if (deletedCustomProviders.scope === scope && snapshot) {
    for (const view of snapshot.views) {
      const marker = deletedCustomProviders.entries.get(view.id);
      if (marker && view.removed !== true && snapshot.deletionVersion >= marker.version) {
        deletedCustomProviders.entries.delete(view.id);
      }
    }
  }
  return new Map(deletedCustomProviders.scope === scope ? deletedCustomProviders.entries : undefined);
}

function hostRoutedSourceStatus(
  hostId: string,
  model: string,
  engine: ModelGroupPluginSourceView | undefined,
  view: ProviderView | undefined,
  access: ModelDisableOverrides,
  deletedName: string | undefined,
): ModelGroupSourceStatus {
  const sourceName = view?.name ?? deletedName ?? hostId;
  if (view?.removed || (!view && deletedName !== undefined)) return { kind: 'disabled', reason: 'removed', sourceName };
  if (engine?.suspended || (engine && isProviderDisabled(access, engine.providerId))) {
    return { kind: 'disabled', reason: 'suspended', sourceName: engine.name };
  }
  if (view?.suspended || isProviderDisabled(access, hostId)) return { kind: 'disabled', reason: 'suspended', sourceName };

  const xai = isHostModelXaiSubscription(hostId, view);
  const wireId = stripHostRoutedModelPrefix(model, hostId, xai);
  const matches = engine?.boundByokModels !== undefined
    ? view?.byokPluginModels?.filter(item => item.id === model) ?? []
    : Object.values(view?.models ?? {}).flatMap(entries => entries.filter(item =>
        stripHostRoutedModelPrefix(item.id, hostId, xai) === wireId));
  if (isModelDisabled(access, hostId, model) || isModelDisabled(access, hostId, wireId)
    || (matches.length > 0 && matches.every(item => item.disabled || isModelDisabled(access, hostId, item.id)))) {
    return { kind: 'disabled', reason: 'model-disabled', sourceName, modelName: matches[0]?.name ?? model };
  }
  return { kind: engine && view && resolveHostRoutedPluginProviderModel(engine, view, model) ? 'normal' : 'unknown' };
}

export function modelGroupSourceStatus(
  source: ModelGroupSourceIdentity,
  views: readonly ProviderView[],
  plugins: readonly ModelGroupPluginSourceView[],
  access: ModelDisableOverrides,
  deletions?: ReadonlyMap<string, { name: string; agents: readonly string[] }>,
): ModelGroupSourceStatus {
  const { agentDeviceId, agentKind, model } = source;
  if (agentDeviceId && isProviderShareAgentDeviceId(agentDeviceId)) return { kind: 'unknown' };
  const providerId = source.providerId.trim();
  const hostId = !agentDeviceId && agentKind === 'acp' ? pluginEngineHostProviderIdFromProviderId(providerId) : null;
  if (hostId) {
    if (isProviderDisabled(access, providerId)) return { kind: 'disabled', reason: 'suspended', sourceName: providerId };
    if (isModelDisabled(access, providerId, model)) {
      return { kind: 'disabled', reason: 'model-disabled', sourceName: providerId, modelName: model };
    }
    const key = pluginEngineKeyFromProviderId(providerId);
    const engineId = key && pluginEngineProviderId(key);
    return hostRoutedSourceStatus(hostId, model, plugins.find(item => item.providerId === engineId),
      views.find(item => item.id === hostId), access, deletions?.get(hostId)?.name);
  }
  const configuredProviderId = agentDeviceId ? remoteProviderDisableKey(agentDeviceId, providerId) : providerId;
  const agent = agentKind === 'cc' ? 'claude-code' : agentKind;
  const engine = agent === 'acp' ? plugins.find(item => item.providerId === providerId) : undefined;
  const view = agent !== 'acp' ? views.find(item => item.id === providerId && item.agents.includes(agent)) : undefined;
  const deleted = !agentDeviceId && !view ? deletions?.get(providerId) : undefined;
  if (deleted && deleted.agents.includes(agent)) return { kind: 'disabled', reason: 'removed', sourceName: deleted.name };
  const sourceName = engine?.name ?? view?.name ?? providerId;
  if (view?.removed === true) return { kind: 'disabled', reason: 'removed', sourceName };
  if (isProviderDisabled(access, configuredProviderId) || view?.suspended === true || engine?.suspended === true) {
    return { kind: 'disabled', reason: 'suspended', sourceName };
  }
  const entry = view && agent !== 'acp' ? findCatalogModel(view, model, agent, { exact: true }) : undefined;
  if (entry?.disabled === true || isModelDisabled(access, configuredProviderId, model)
    || (entry && isModelDisabled(access, configuredProviderId, entry.id))
    || (model === PLUGIN_ENGINE_DEFAULT_MODEL && engine?.defaultModelAllowed === false)
    || isPluginEngineModelDisabled(model, engine?.disabledModels?.map(item => item.id))) {
    return { kind: 'disabled', reason: 'model-disabled', sourceName,
      modelName: entry?.name ?? engine?.disabledModels?.find(item => item.id === model)?.displayName ?? model };
  }
  return { kind: entry || engine?.models.some(item => item.id === model) ? 'normal' : 'unknown' };
}
