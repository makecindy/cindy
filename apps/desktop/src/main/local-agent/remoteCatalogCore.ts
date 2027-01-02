import type { AgentKind } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';
import type { ProviderGroupConfig } from '../../shared/providerGroup.js';
import { collectRemoteProviderGroups, remoteProviderEntryKey } from '../../shared/remoteProviderGroups.js';
import { LOCAL_AGENT_ROUTE, localAgentModels, type LocalAgentModel } from './catalog.js';

export interface RemoteCatalogSource { deviceId: string; label: string; providerId?: string }

interface SourceCatalog {
  source: RemoteCatalogSource;
  available: readonly unknown[];
  views: readonly ProviderView[];
}

export function projectRemoteSource({ source, views, available }: SourceCatalog) {
  const engines = available.filter((kind): kind is AgentKind => kind === 'pi' || kind === 'codex' || kind === 'claude-code');
  const scoped = views.filter(view => source.providerId === undefined || view.id === source.providerId);
  const models = localAgentModels(scoped, engines, source);
  const providers = scoped.filter(view => models.some(model => model[LOCAL_AGENT_ROUTE]?.providerId === view.id));
  return { source, providers, models };
}

export function projectRemoteCatalog(
  catalogs: readonly ReturnType<typeof projectRemoteSource>[],
  localGroups: Readonly<Record<string, ProviderGroupConfig>>,
  localModels: readonly LocalAgentModel[],
): LocalAgentModel[] {
  const groupCatalogs = catalogs.map(({ source, providers }) => ({ deviceId: source.deviceId, providers }));
  const { hidden } = collectRemoteProviderGroups(groupCatalogs);
  const choiceKey = (model: LocalAgentModel) => JSON.stringify([model.engine, model.model]);
  const represented = new Map<string, Record<string, ProviderGroupConfig>>();
  for (const model of localModels) {
    const group = localGroups[model.provider];
    if (!group) continue;
    const key = choiceKey(model);
    const groups = represented.get(key) ?? {};
    groups[model.provider] = group;
    represented.set(key, groups);
  }
  const hiddenByChoice = new Map([...represented].map(([key, groups]) =>
    [key, collectRemoteProviderGroups(groupCatalogs, groups).hidden]));
  return catalogs.flatMap(({ source, models }) => models.filter(model =>
    !(hiddenByChoice.get(choiceKey(model)) ?? hidden).has(
      remoteProviderEntryKey(source.deviceId, model[LOCAL_AGENT_ROUTE]!.providerId))));
}
