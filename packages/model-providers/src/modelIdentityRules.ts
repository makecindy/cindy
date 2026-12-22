import identityRules from '../catalog/model-identity.json';
import {
  buildNormalizedCandidates,
  collectCandidateVocabulary,
  createModelIdentityResolver,
  matchAllowedModel,
  type ModelIdentityConfig,
  type NormalizedCandidates,
} from './modelIdentity/index.js';

export { ORG_BYOK_PREFIX, stripContextWindowSuffix } from './modelIdentity/index.js';

const input = { catalog: {}, config: identityRules as ModelIdentityConfig };
const identity = createModelIdentityResolver(input);
const vocabulary = collectCandidateVocabulary(input);
const vendors = new Set(vocabulary.vendors);
const channels = new Set(vocabulary.hosts);
const prefixes = { vendors, hosts: channels };

export function modelFamily(model: { id: string; displayName?: string | null }): string {
  const family = identity.family(model.id);
  return family === 'other' && model.displayName ? identity.family(model.displayName) : family;
}

export function recognizedModelFamily(id: string): string | undefined {
  const slash = id.indexOf('/');
  const namespace = slash > 0 ? id.slice(0, slash).toLowerCase() : undefined;
  return namespace && !vendors.has(namespace) && !channels.has(namespace) ? undefined : identity.family(id);
}

export function modelCandidates(raw: string): NormalizedCandidates {
  return buildNormalizedCandidates(raw, prefixes);
}

export function matchAllowedModelId(raw: string, allowed: ReadonlySet<string>): string | undefined {
  return matchAllowedModel(raw, allowed, prefixes);
}

export function sameModelKey(id: string): string {
  return modelCandidates(id).aliases.at(-1) ?? id;
}

export function stripModelVendor(id: string): string {
  const slash = id.indexOf('/');
  return slash > 0 && vendors.has(id.slice(0, slash).toLowerCase()) ? id.slice(slash + 1) : id;
}

export function stripFlattenedVendor(id: string): string {
  for (let dash = id.indexOf('-'); dash > 0; dash = id.indexOf('-', dash + 1)) {
    const vendor = id.slice(0, dash).toLowerCase();
    if (!vendors.has(vendor)) continue;
    const rest = id.slice(dash + 1);
    return identity.family(rest) === identity.familyOf(vendor) ? rest : id;
  }
  return id;
}
