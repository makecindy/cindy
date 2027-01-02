import identityRules from '../catalog/model-identity.json';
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
const exactModelIds = configuredExactModelIds(identityRules as ModelIdentityConfig);

export function modelFamily(model: { id: string; displayName?: string | null }): string {
  const family = identity.family(model.id);
  return family === 'other' && model.displayName ? identity.family(model.displayName) : family;
}

export function recognizedModelFamily(id: string): string | undefined {
  const exact = matchConfiguredExactModel(id, exactModelIds);
  if (exact) return identity.family(exact.base);
  const slash = id.indexOf('/');
  const namespace = slash > 0 ? id.slice(0, slash).toLowerCase() : undefined;
  if (!namespace || vendors.has(namespace) || channels.has(namespace)) return identity.family(id);

  if (namespace === 'models' || identity.familyOf(namespace) === 'google') {
    const modelId = id.slice(slash + 1);
    if (!modelId.includes('/') && identity.family(modelId) === 'google') return 'google';
  }
  return undefined;
}

export function modelCandidates(raw: string): NormalizedCandidates {
  const exact = matchConfiguredExactModel(raw, exactModelIds);
  if (exact) return exactModelCandidates(exact);
  return buildNormalizedCandidates(raw, prefixes);
}

const HYPHEN_CLAUDE_VERSION = /^((?:[^/]*\/)?claude-(?:opus|sonnet|haiku|fable|mythos)-)(\d{1,3})-(\d{1,3})(?=$|[-/:\[])/i;

export function matchAllowedModelId(raw: string, allowed: ReadonlySet<string>): string | undefined {
  const exact = matchConfiguredExactModel(raw, exactModelIds);
  if (exact) return matchExactAllowedCandidate(exact, allowed);
  const matched = matchAllowedModel(raw, allowed, prefixes);
  if (matched) return matched;
  for (const candidate of modelCandidates(raw).primary) {
    const dotted = candidate.replace(HYPHEN_CLAUDE_VERSION, '$1$2.$3');
    if (dotted === candidate) continue;
    const hit = matchAllowedModel(dotted, allowed, prefixes);
    if (hit) return hit;
  }
  return undefined;
}

const GEMINI_TOKEN = /(?:^|[/._\s-])gemini(?:$|[/._\s\d-])/i;

export function isGeminiModel(model: { id?: string | null; displayName?: string | null }): boolean {
  const id = model.id?.trim() ?? '';
  const idFamily = recognizedModelFamily(id);
  if (idFamily === 'google') {
    const modelId = id.slice(id.lastIndexOf('/') + 1);
    if (GEMINI_TOKEN.test(modelId)) return true;
    const modelFamily = identity.family(modelId);
    if (modelFamily !== 'other' && modelFamily !== 'unknown') return false;
  } else if (idFamily && idFamily !== 'other' && idFamily !== 'unknown') {
    return false;
  }

  const displayName = model.displayName ?? '';
  return identity.family(displayName) === 'google' && GEMINI_TOKEN.test(displayName);
}

export function sameModelKey(id: string): string {
  return modelCandidates(id).aliases.at(-1) ?? id;
}

export function stripModelVendor(id: string): string {
  const slash = id.indexOf('/');
  return slash > 0 && vendors.has(id.slice(0, slash).toLowerCase()) ? id.slice(slash + 1) : id;
}

export function stripFlattenedVendor(id: string, acceptsModelId: (id: string, vendor: string) => boolean = () => true): string {
  for (let dash = id.lastIndexOf('-'); dash > 0; dash = id.lastIndexOf('-', dash - 1)) {
    const vendor = id.slice(0, dash).toLowerCase();
    if (!vendors.has(vendor)) continue;
    const rest = id.slice(dash + 1);
    if (identity.family(rest) === identity.familyOf(vendor) && acceptsModelId(rest, vendor)) return rest;
  }
  return id;
}
