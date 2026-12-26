import {
  buildNormalizedCandidates,
  stripContextWindowSuffix,
  type ModelIdentityConfig,
  type NormalizedCandidates,
} from './modelIdentity/index.js';

const NO_PREFIXES = { vendors: new Set<string>(), hosts: new Set<string>() };

export interface ExactModelMatch {
  base: string;
  candidates: string[];
}

export function configuredExactModelIds(config: ModelIdentityConfig | undefined): ReadonlySet<string> {
  return new Set(
    (config?.families ?? [])
      .flatMap((family) => family.ids ?? [])
      .map((id) => id.toLowerCase()),
  );
}

export function matchConfiguredExactModel(raw: string, exactIds: ReadonlySet<string>): ExactModelMatch | undefined {
  if (exactIds.size === 0) return undefined;
  const trimmed = raw.trim();
  const stripped = stripContextWindowSuffix(trimmed);
  if (!stripped) return undefined;
  if (exactIds.has(stripped.toLowerCase())) return { base: stripped, candidates: [stripped] };
  const normalized = buildNormalizedCandidates(trimmed, NO_PREFIXES);
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const candidate of [...normalized.primary, ...normalized.secondary]) {
    const lower = candidate.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    candidates.push(candidate);
    if (exactIds.has(lower)) return { base: candidate, candidates };
  }
  return undefined;
}

export function exactModelCandidates(match: ExactModelMatch): NormalizedCandidates {
  return { aliases: [match.base], primary: [match.base], secondary: [] };
}

const allowedLowerIndexes = new WeakMap<ReadonlySet<string>, Map<string, string>>();

function allowedLowerIndex(allowed: ReadonlySet<string>): Map<string, string> {
  let index = allowedLowerIndexes.get(allowed);
  if (!index) {
    index = new Map();
    for (const id of allowed) {
      const lower = id.toLowerCase();
      if (!index.has(lower)) index.set(lower, id);
    }
    allowedLowerIndexes.set(allowed, index);
  }
  return index;
}

export function matchExactAllowedCandidate(match: ExactModelMatch, allowed: ReadonlySet<string>): string | undefined {
  const index = allowedLowerIndex(allowed);
  for (const candidate of match.candidates) {
    const hit = index.get(candidate.toLowerCase());
    if (hit) return hit;
  }
  return undefined;
}
