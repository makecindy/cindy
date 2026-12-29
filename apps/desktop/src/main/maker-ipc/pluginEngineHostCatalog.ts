import {
  isModelDisabled,
  isModelVisible,
  isProviderDisabled,
  unifiedModelEntries,
  type AgentKind,
  type ModelDisableOverrides,
  type ProviderView,
} from '@cindy/model-providers';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isHostModelXaiSubscription,
  matchingHostRoutedPluginHarnesses,
  pluginEngineHostRoutedProviderId,
  resolveHostRoutedPluginHarnessEfforts,
  resolveHostRoutedPluginHarnessModelIds,
  stripXaiSubscriptionModelPrefix,
  xaiSubscriptionModelAliases,
  type PluginEngineEffort,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';

export interface PluginEngineHostCatalog {
  providers: readonly ProviderView[];
  access?: ModelDisableOverrides;
  visibilityOverride?: (agent: AgentKind, providerId: string, modelId: string) => boolean | undefined;
}

interface HostRoutedModel {
  id: string;
  label: string;
  efforts: PluginEngineEffort[];
  defaultEffort: PluginEngineEffort | '';
}

export interface HostRoutedEngineDescriptor {
  providerId: string;
  name: string;
  available: true;
  models: HostRoutedModel[];
}

function isHostModelDisabled(access: ModelDisableOverrides | undefined, provider: ProviderView, model: string): boolean {
  const aliases = isHostModelXaiSubscription(provider.id, provider)
    ? xaiSubscriptionModelAliases(model, provider.id) : [model];
  return aliases.some(id => isModelDisabled(access, provider.id, id));
}

export function hostRoutedEngineDescriptors(
  engines: readonly PluginEngineView[],
  catalog: PluginEngineHostCatalog,
): HostRoutedEngineDescriptor[] {
  const providers = catalog.providers.filter(provider =>
    provider.connected && !provider.suspended && !isProviderDisabled(catalog.access, provider.id));
  const byId = new Map(providers.map(provider => [provider.id, provider]));
  const entries = unifiedModelEntries({
    providers,
    isVisible: (providerId, model, agent) =>
      !isHostModelDisabled(catalog.access, byId.get(providerId)!, model.id)
      && isModelVisible(catalog.visibilityOverride?.(agent, providerId, model.id), model.defaultEnabled),
  });
  const descriptors = new Map<string, HostRoutedEngineDescriptor>();
  for (const entry of entries) {
    const provider = byId.get(entry.providerId)!;
    for (const engine of matchingHostRoutedPluginHarnesses(engines, entry, null, provider)) {
      const providerId = pluginEngineHostRoutedProviderId(engine.key, provider.id);
      for (const { agent, modelId } of resolveHostRoutedPluginHarnessModelIds(engine, entry)) {
        if (modelId === PLUGIN_ENGINE_DEFAULT_MODEL || isHostModelDisabled(catalog.access, provider, modelId)) continue;
        let descriptor = descriptors.get(providerId);
        if (!descriptor) {
          descriptor = { providerId, name: engine.name, available: true, models: [] };
          descriptors.set(providerId, descriptor);
        }
        if (descriptor.models.some(model => model.id === modelId)) continue;
        descriptor.models.push({
          id: modelId,
          label: entry.displayName,
          ...resolveHostRoutedPluginHarnessEfforts(engine, entry, agent),
        });
      }
    }
  }
  return [...descriptors.values()];
}

export function resolveHostRoutedEngineModel(
  engine: PluginEngineView,
  catalog: PluginEngineHostCatalog,
  hostProviderId: string,
  modelId: string,
): HostRoutedModel | undefined {
  const provider = catalog.providers.find(item => item.id === hostProviderId);
  if (!provider) return undefined;
  const providerId = pluginEngineHostRoutedProviderId(engine.key, hostProviderId);
  const descriptor = hostRoutedEngineDescriptors([engine], catalog).find(item => item.providerId === providerId);
  const models = descriptor?.models ?? [];
  const exact = models.find(model => model.id === modelId);
  if (exact || !isHostModelXaiSubscription(provider.id, provider)) return exact;
  const id = stripXaiSubscriptionModelPrefix(modelId, provider.id);
  return models.find(model => stripXaiSubscriptionModelPrefix(model.id, provider.id) === id);
}
