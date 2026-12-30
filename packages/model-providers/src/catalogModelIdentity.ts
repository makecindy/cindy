import { BUNDLED_CATALOG } from './catalog.js';
import { buildCatalogModelIdentity, type CatalogModelIdentity } from './registryModelIdentity.js';
import type { ModelIdentityCatalog } from './modelIdentity/index.js';
import type { Catalog } from './types.js';

export type { CatalogModelIdentity };

const byCatalog = new WeakMap<Catalog, CatalogModelIdentity>();

export function catalogModelIdentity(catalog: Catalog = BUNDLED_CATALOG): CatalogModelIdentity {
  const cached = byCatalog.get(catalog);
  if (cached) return cached;
  const identity = buildCatalogModelIdentity(
    catalog as ModelIdentityCatalog,
    BUNDLED_CATALOG.modelRegistry?.modelIdentity,
  );
  byCatalog.set(catalog, identity);
  return identity;
}
