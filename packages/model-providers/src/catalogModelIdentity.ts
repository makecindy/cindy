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
  recognizedFamily(rawModel: string): string | undefined;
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
  const resolver = createModelIdentityResolver(input);
  const identity: CatalogModelIdentity = {
    resolver,
    candidates: (rawModel, stripHosts = true) =>
      buildNormalizedCandidates(rawModel, stripHosts ? { vendors, hosts } : { vendors }),
    matchAllowed: (rawModel, allowed) => matchAllowedModel(rawModel, allowed, { vendors, hosts }),
    recognizedFamily: (rawModel) => {
      const slash = rawModel.indexOf('/');
      const namespace = slash > 0 ? rawModel.slice(0, slash).toLowerCase() : undefined;
      return namespace && !vendors.has(namespace) && !hosts.has(namespace) ? undefined : resolver.family(rawModel);
    },
  };
  byCatalog.set(catalog, identity);
  return identity;
}
