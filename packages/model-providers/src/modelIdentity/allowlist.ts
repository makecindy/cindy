import { buildNormalizedCandidates, ORG_BYOK_PREFIX, type CandidateOptions } from './normalize.js';

const lowerIndexes = new WeakMap<ReadonlySet<string>, Map<string, string>>();

function lowerIndex(allowed: ReadonlySet<string>): Map<string, string> {
  const cached = lowerIndexes.get(allowed);
  if (cached) return cached;
  const index = new Map<string, string>();
  for (const id of allowed) {
    const lower = id.toLowerCase();
    if (!index.has(lower)) index.set(lower, id);
  }
  lowerIndexes.set(allowed, index);
  return index;
}

function pick(candidates: readonly string[], index: Map<string, string>): string | undefined {
  for (const bare of [true, false]) {
    for (const cand of candidates) {
      if (cand.includes('/') === bare) continue;
      const hit = index.get(cand.toLowerCase());
      if (hit) return hit;
    }
  }
  return undefined;
}

export function matchAllowedModel(
  rawModel: string,
  allowed: ReadonlySet<string>,
  options: CandidateOptions,
): string | undefined {
  const raw = rawModel.trim();
  if (!raw || ORG_BYOK_PREFIX.test(raw)) return undefined;
  const index = lowerIndex(allowed);
  const { aliases, primary, secondary } = buildNormalizedCandidates(raw, options);
  return pick(aliases, index) ?? pick(primary, index) ?? pick(secondary, index);
}
