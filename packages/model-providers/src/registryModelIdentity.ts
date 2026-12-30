import bundled from '../catalog/model-registry.json';
import {
  configuredExactModelIds,
  exactModelCandidates,
  matchConfiguredExactModel,
  matchExactAllowedCandidate,
} from './exactModelCandidates.js';
import {
  buildNormalizedCandidates,
  collectCandidateVocabulary,
  createModelIdentityResolver,
  matchAllowedModel,
  type ModelIdentityCatalog,
  type ModelIdentityConfig,
  type ModelIdentityResolver,
  type NormalizedCandidates,
} from './modelIdentity/index.js';
import type { ModelRegistry } from './modelAccessBean.js';

export interface CatalogModelIdentity {
  resolver: ModelIdentityResolver;
  candidates(rawModel: string, stripHosts?: boolean): NormalizedCandidates;
  matchAllowed(rawModel: string, allowed: ReadonlySet<string>): string | undefined;
  recognizedFamily(rawModel: string): string | undefined;
}

const bundledRegistry = bundled as unknown as ModelRegistry;
const byRegistry = new WeakMap<ModelRegistry, CatalogModelIdentity>();

export function buildCatalogModelIdentity(
  catalog: ModelIdentityCatalog,
  fallbackConfig: ModelIdentityConfig | undefined = bundledRegistry.modelIdentity,
): CatalogModelIdentity {
  const input = {
    catalog,
    config: catalog.modelRegistry?.modelIdentity ?? fallbackConfig,
  };
  const vocabulary = collectCandidateVocabulary(input);
  const vendors = new Set(vocabulary.vendors);
  const hosts = new Set(vocabulary.hosts);
  const exactModelIds = configuredExactModelIds(input.config as ModelIdentityConfig | undefined);
  const resolver = createModelIdentityResolver(input);
  return {
    resolver,
    candidates: (rawModel, stripHosts = true) => {
      const exact = matchConfiguredExactModel(rawModel, exactModelIds);
      if (exact) return exactModelCandidates(exact);
      return buildNormalizedCandidates(rawModel, stripHosts ? { vendors, hosts } : { vendors });
    },
    matchAllowed: (rawModel, allowed) => {
      const exact = matchConfiguredExactModel(rawModel, exactModelIds);
      if (exact) return matchExactAllowedCandidate(exact, allowed);
      return matchAllowedModel(rawModel, allowed, { vendors, hosts });
    },
    recognizedFamily: (rawModel) => {
      const exact = matchConfiguredExactModel(rawModel, exactModelIds);
      if (exact) return resolver.family(exact.base);
      const slash = rawModel.indexOf('/');
      const namespace = slash > 0 ? rawModel.slice(0, slash).toLowerCase() : undefined;
      return namespace && !vendors.has(namespace) && !hosts.has(namespace) ? undefined : resolver.family(rawModel);
    },
  };
}

export function registryModelIdentity(registry: ModelRegistry): CatalogModelIdentity {
  const cached = byRegistry.get(registry);
  if (cached) return cached;
  const identity = buildCatalogModelIdentity({ modelRegistry: registry });
  byRegistry.set(registry, identity);
  return identity;
}

export function bundledModelIdentity(): CatalogModelIdentity {
  return registryModelIdentity(bundledRegistry);
}
