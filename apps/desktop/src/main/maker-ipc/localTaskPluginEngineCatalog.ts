import { isModelVisible, unifiedModelEntries, type AgentKind, type CatalogModel, type ProviderView } from '@cindy/model-providers';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isPureHostRoutedPluginEngine,
  matchingHostRoutedPluginHarnesses,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineHostRoutedProviderId,
  resolveHostRoutedPluginHarnessEfforts,
  resolveHostRoutedPluginHarnessModelIds,
  type PluginEngineView,
} from '../../shared/pluginEngines.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { getModelVisibilityOverride, waitForModelVisibilityMirror } from '../maker-host/model-visibility-mirror.js';
import { listPluginEngineViews, pluginEngineDescriptors } from './pluginEnginesIpc.js';

export type HostModelCatalog = {
  providers: readonly ProviderView[];
  enabled: (agent: AgentKind, providerId: string, model: CatalogModel) => boolean;
};

export function hostRoutedTaskEngineViews(engines: readonly PluginEngineView[], catalog: HostModelCatalog): PluginEngineView[] {
  const candidates = engines.filter(engine => engine.hostModelRouting?.protocols.length);
  if (!candidates.length) return [];
  const providers = catalog.providers.filter(provider => provider.connected && !provider.suspended && !provider.modelDiscoveryFailure);
  const providerById = new Map(providers.map(provider => [provider.id, provider]));
  const entries = unifiedModelEntries({
    providers,
    isVisible: (providerId, model, agent) => catalog.enabled(agent, providerId, model),
    includeHiddenProviders: true,
    scope: 'draft',
  });
  const routes = new Map<string, PluginEngineView>();
  const seenModels = new Set<string>();
  for (const entry of entries) {
    const matched = matchingHostRoutedPluginHarnesses(candidates, entry, null, providerById.get(entry.providerId));
    for (const engine of matched) {
      const providerId = pluginEngineHostRoutedProviderId(engine.key, entry.providerId);
      for (const { agent, modelId } of resolveHostRoutedPluginHarnessModelIds(engine, entry)) {
        const choiceId = JSON.stringify([providerId, modelId]);
        if (modelId === PLUGIN_ENGINE_DEFAULT_MODEL || seenModels.has(choiceId)) continue;
        seenModels.add(choiceId);
        let route = routes.get(providerId);
        if (!route) {
          route = { ...engine, providerId, models: [], disabledModels: undefined, modelEfforts: undefined, defaultModelAllowed: false };
          routes.set(providerId, route);
        }
        const { efforts, defaultEffort } = resolveHostRoutedPluginHarnessEfforts(engine, entry, agent ?? entry.recommended);
        route.models.push({ id: modelId, displayName: entry.displayName || modelId, efforts, defaultEffort: defaultEffort || undefined });
      }
    }
  }
  return [...routes.values()];
}

export function localHostModelEnabled(agent: AgentKind, providerId: string, model: Pick<CatalogModel, 'id' | 'defaultEnabled'>): boolean {
  return isModelVisible(getModelVisibilityOverride(agent, providerId, model.id), model.defaultEnabled);
}

export async function readLocalTaskPluginEngines(requestedProviderId?: string | null): Promise<PluginEngineView[]> {
  const engines = listPluginEngineViews();
  const standalone = engines.filter(engine => !isPureHostRoutedPluginEngine(engine));
  if (requestedProviderId !== undefined && !pluginEngineHostProviderIdFromProviderId(requestedProviderId)) return standalone;
  if (!engines.some(engine => engine.hostModelRouting?.protocols.length)) return standalone;
  const owner = activeOwnerScopeKey();
  if (isAppSessionBoundaryPending()) throw new Error('账号已变化，请重新查询');
  const providers = await waitForModelVisibilityMirror()
    .then(() => getDesktopProviderService({ allowSideEffects: false }).listProviders({ allowSideEffects: false }))
    .catch(() => []);
  if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) throw new Error('账号已变化，请重新查询');
  return [...standalone, ...hostRoutedTaskEngineViews(engines, { providers, enabled: localHostModelEnabled })];
}

export async function localPluginEngineDescriptors(forCompanionTask?: boolean) {
  return forCompanionTask ? pluginEngineDescriptors(await readLocalTaskPluginEngines()) : pluginEngineDescriptors(listPluginEngineViews());
}
