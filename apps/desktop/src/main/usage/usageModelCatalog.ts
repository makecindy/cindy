import { PROVIDER_MODEL_CATALOG, type Catalog } from '@cindy/model-providers';
import { createUsageModelResolver } from '../../shared/usageModelLabel.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';

function* catalogUsageModels(catalog: Catalog) {
  for (const base of catalog.modelRegistry?.baseModels ?? []) {
    yield { id: base.id, name: base.defaults.name };
  }
  for (const provider of catalog.providers) {
    for (const models of Object.values(provider.models)) yield* models ?? [];
  }
  // Include independently priced models from provider presets after the active catalog.
  for (const models of Object.values(PROVIDER_MODEL_CATALOG.providers)) yield* models;
}

const usageModelResolvers = new WeakMap<Catalog, ReturnType<typeof createUsageModelResolver>>();

export function usageModelResolver(catalog: Catalog = getActiveCatalog()) {
  const cached = usageModelResolvers.get(catalog);
  if (cached) return cached;
  const resolve = createUsageModelResolver(catalogUsageModels(catalog));
  usageModelResolvers.set(catalog, resolve);
  return resolve;
}
