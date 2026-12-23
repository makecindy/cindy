import { buildNormalizedCandidates, ORG_BYOK_PREFIX, type CandidateOptions } from './normalize.js';

const lowerIndexes = new WeakMap<ReadonlySet<string>, Map<string, string>>();
const bareIndexes = new WeakMap<ReadonlySet<string>, WeakMap<ReadonlySet<string>, Map<string, string>>>();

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

function bareIndex(allowed: ReadonlySet<string>, vendors: ReadonlySet<string>): Map<string, string> {
  let byVendors = bareIndexes.get(allowed);
  if (!byVendors) bareIndexes.set(allowed, (byVendors = new WeakMap()));
  const cached = byVendors.get(vendors);
  if (cached) return cached;
  const index = new Map<string, string>();
  for (const id of allowed) {
    const slash = id.indexOf('/');
    if (slash <= 0 || !vendors.has(id.slice(0, slash).toLowerCase())) continue;
    const bare = id.slice(slash + 1).toLowerCase();
    if (!bare.includes('/') && !index.has(bare)) index.set(bare, id);
  }
  byVendors.set(vendors, index);
  return index;
}

function pick(candidates: readonly string[], indexes: readonly Map<string, string>[]): string | undefined {
  for (const index of indexes) {
    for (const bare of [true, false]) {
      for (const cand of candidates) {
        if (cand.includes('/') === bare) continue;
        const hit = index.get(cand.toLowerCase());
        if (hit) return hit;
      }
    }
  }
  return undefined;
}

function pickPerCandidate(
  candidates: readonly string[],
  index: Map<string, string>,
  unprefixed: Map<string, string>,
): string | undefined {
  for (const bare of [true, false]) {
    for (const cand of candidates) {
      if (cand.includes('/') === bare) continue;
      const lower = cand.toLowerCase();
      const hit = index.get(lower) ?? unprefixed.get(lower);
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
  const unprefixed = bareIndex(allowed, options.vendors);
  return (
    pick(aliases, [index, unprefixed]) ??
    pickPerCandidate(primary, index, unprefixed) ??
    pickPerCandidate(secondary, index, unprefixed)
  );
}
