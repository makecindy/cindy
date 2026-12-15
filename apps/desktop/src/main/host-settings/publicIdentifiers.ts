import { BUNDLED_CATALOG, type Catalog } from '@cindy/model-providers';
import type { SettingsPublicIdentifiers } from './snapshotProjectionV2.js';

export function settingsPublicIdentifiersFromBundledCatalog(catalog: Catalog): SettingsPublicIdentifiers {
  const models = new Set<string>();
  const providers = new Set<string>();
  for (const provider of catalog.providers) {
    providers.add(provider.id);
    for (const list of Object.values(provider.models)) for (const model of list ?? []) models.add(model.id);
  }
  for (const model of catalog.modelRegistry?.models ?? []) {
    models.add(model.id);
    for (const route of model.routes) { providers.add(route.providerId); models.add(route.modelId); }
  }
  return { models, providers };
}

export function getSettingsPublicIdentifiers(): SettingsPublicIdentifiers {
  return settingsPublicIdentifiersFromBundledCatalog(BUNDLED_CATALOG);
}
