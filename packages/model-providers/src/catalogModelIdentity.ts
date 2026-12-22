import { BUNDLED_CATALOG } from './catalog.js';
import {
  buildNormalizedCandidates,
  collectCandidateVocabulary,
  createModelIdentityResolver,
  matchAllowedModel,
  type ModelIdentityCatalog,
  type ModelIdentityResolver,
  type NormalizedCandidates,
} from './modelIdentity/index.js';
import type { Catalog } from './types.js';

export interface CatalogModelIdentity {
  resolver: ModelIdentityResolver;
  candidates(rawModel: string, stripHosts?: boolean): NormalizedCandidates;
  matchAllowed(rawModel: string, allowed: ReadonlySet<string>): string | undefined;
}

const byCatalog = new WeakMap<Catalog, CatalogModelIdentity>();

export function catalogModelIdentity(catalog: Catalog = BUNDLED_CATALOG): CatalogModelIdentity {
  const cached = byCatalog.get(catalog);
  if (cached) return cached;
  const input = {
    catalog: catalog as ModelIdentityCatalog,
    config: catalog.modelRegistry?.modelIdentity ?? BUNDLED_CATALOG.modelRegistry?.modelIdentity,
  };
  const vocabulary = collectCandidateVocabulary(input);
  const vendors = new Set(vocabulary.vendors);
  const hosts = new Set(vocabulary.hosts);
  const identity: CatalogModelIdentity = {
    resolver: createModelIdentityResolver(input),
    candidates: (rawModel, stripHosts = true) =>
      buildNormalizedCandidates(rawModel, stripHosts ? { vendors, hosts } : { vendors }),
    matchAllowed: (rawModel, allowed) => matchAllowedModel(rawModel, allowed, { vendors, hosts }),
  };
  byCatalog.set(catalog, identity);
  return identity;
}
