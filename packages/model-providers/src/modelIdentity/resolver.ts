import { buildNormalizedCandidates, ORG_BYOK_PREFIX, stripContextWindowSuffix, stripGatewayHost, type CandidateOptions } from './normalize.js';
import {
  OTHER_FAMILY,
  UNKNOWN_FAMILY,
  type ModelFamilyDefinition,
  type ModelIdentity,
  type ModelIdentityCatalogModel,
  type ModelIdentityConfig,
  type ModelIdentityMatch,
  type ResolveModelOptions,
} from './types.js';
import { collectCandidateVocabulary, type ModelIdentitySource } from './vocabulary.js';

const PAREN_VARIANT_SUFFIX = /(?:^|\s)\((?:global|us|eu|au|jp|india|free|pro|batch|latest)\)$/i;
const SENTINEL_IDS = new Set(['unknown', 'other', 'byok']);
const MIXED_FAMILY = 'mixed';
const CINDY_FAMILY = 'cindy';

interface Entry {
  id: string;
  name: string;
}

interface CompiledFamily {
  id: string;
  label: string;
  vendors: string[];
  patterns: RegExp[];
}

export interface ModelIdentityResolver {
  resolve(rawModel: string, options?: ResolveModelOptions): ModelIdentity;
  family(rawModel: string, options?: ResolveModelOptions): string;
  familyLabel(family: string): string;
  families(): ReadonlyArray<{ id: string; label: string }>;
  isKnownFamily(family: string | undefined): boolean;
  normalizeFamily(family: string | undefined): string | undefined;
  familyOf(name: string | undefined): string | undefined;
}

export function isRawIdLabel(label: string, id: string): boolean {
  const tail = id.slice(id.lastIndexOf('/') + 1);
  if (label === tail || label.includes('/')) return true;
  const lowerLabel = label.toLowerCase();
  return label === lowerLabel && (lowerLabel === id.toLowerCase() || lowerLabel === tail.toLowerCase());
}

function preferDisplayLabel(prior: string | undefined, next: string, id: string): string {
  if (!prior || prior === next) return next;
  const priorRaw = isRawIdLabel(prior, id);
  const nextRaw = isRawIdLabel(next, id);
  if (priorRaw && !nextRaw) return next;
  if (!priorRaw && nextRaw) return prior;
  const priorParen = prior.includes('(');
  const nextParen = next.includes('(');
  if (priorParen && !nextParen) return next;
  if (!priorParen && nextParen) return prior;
  return id;
}

function own<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

export function createModelIdentityResolver(input: ModelIdentitySource): ModelIdentityResolver {
  const config: ModelIdentityConfig | undefined = input.config ?? input.catalog.modelRegistry?.modelIdentity;
  const familyDefs: ModelFamilyDefinition[] = config?.families ?? [
    { id: OTHER_FAMILY, label: 'Other' },
    { id: UNKNOWN_FAMILY, label: 'Unknown' },
  ];
  const familyLabels = new Map(familyDefs.map((f) => [f.id, f.label]));
  const vendorFamily = new Map<string, string>();
  const groupFamily = new Map<string, string>();
  const sourceFamily = new Map<string, string>();
  const idFamily = new Map<string, string>();
  const compiled: CompiledFamily[] = [];
  for (const f of familyDefs) {
    for (const v of f.vendors ?? []) vendorFamily.set(v, f.id);
    for (const g of f.groups ?? []) groupFamily.set(g, f.id);
    for (const s of f.sources ?? []) sourceFamily.set(s, f.id);
    for (const m of f.ids ?? []) idFamily.set(m.toLowerCase(), f.id);
    if (f.id === OTHER_FAMILY || f.id === UNKNOWN_FAMILY) continue;
    compiled.push({
      id: f.id,
      label: f.label,
      vendors: f.vendors ?? [],
      patterns: (f.patterns ?? []).map((p) => new RegExp(p, 'i')),
    });
  }
  const vocabulary = collectCandidateVocabulary(input);
  const vendors = new Set(vocabulary.vendors);
  const hosts = new Set(vocabulary.hosts);
  const nameMerges = config?.nameMerges ?? {};

  const familyFromVendorPrefix = (id: string): string | undefined => {
    const slash = id.indexOf('/');
    return slash > 0 ? vendorFamily.get(id.slice(0, slash).toLowerCase()) : undefined;
  };
  const familyFromGroup = (group?: string): string | undefined =>
    group ? groupFamily.get(group.trim().toLowerCase()) : undefined;

  const canonical = new Map<string, Entry>();
  const supplemental = new Map<string, Entry>();
  const familiesLower = new Map<string, string>();
  const allowed = new Set<string>();
  const registerFamily = (id: string, family?: string) => {
    if (!id || !family || family === OTHER_FAMILY || family === UNKNOWN_FAMILY) return;
    const lower = id.toLowerCase();
    if (!familiesLower.has(lower)) familiesLower.set(lower, family);
  };
  const setCanonical = (id: string, name: string, entryId = id) => canonical.set(id, { id: entryId, name });

  const publicIds = input.publicModels?.ids ?? [];
  const publicNames = input.publicModels?.names;
  for (const id of publicIds) {
    allowed.add(id);
    supplemental.set(id, { id, name: own(publicNames, id) ?? id });
  }

  const catalogModel = (m: ModelIdentityCatalogModel, preset: boolean) => {
    const bare = stripContextWindowSuffix(m.id);
    allowed.add(m.id);
    allowed.add(bare);
    if (preset) {
      if (m.id === bare || !canonical.has(bare)) setCanonical(bare, m.name ?? bare);
      setCanonical(m.id, m.name ?? m.id, bare);
    } else {
      setCanonical(m.id, m.name ?? m.id, bare);
      if (bare !== m.id && !canonical.has(bare)) setCanonical(bare, m.name ?? bare);
    }
    const family = familyFromVendorPrefix(bare) ?? familyFromGroup(m.group);
    registerFamily(m.id, family);
    registerFamily(bare, family);
  };
  for (const p of input.catalog.providers ?? []) {
    for (const entries of Object.values(p.models ?? {})) {
      for (const m of entries ?? []) catalogModel(m, false);
    }
  }
  for (const p of input.catalog.presets ?? []) {
    const models = [
      ...(Array.isArray(p.models) ? p.models : []),
      ...Object.values(p.runtimes ?? {}).flatMap((rt) => rt?.models ?? []),
    ];
    for (const m of models) catalogModel(m, true);
  }

  const registry = input.catalog.modelRegistry;
  const baseFamilyById = new Map<string, string>();
  const baseNameById = new Map<string, string>();
  for (const m of registry?.baseModels ?? []) {
    const baseName = m.defaults?.name ?? m.id;
    if (!isRawIdLabel(baseName, m.id)) baseNameById.set(m.id, baseName);
    const family = familyFromVendorPrefix(m.id) ?? familyFromGroup(m.defaults?.group);
    if (!family) continue;
    baseFamilyById.set(m.id, family);
    registerFamily(m.id, family);
    const tail = m.id.includes('/') ? m.id.slice(m.id.indexOf('/') + 1) : '';
    if (tail) registerFamily(tail, family);
    for (const alias of m.aliases ?? []) registerFamily(alias, family);
  }
  const aliases = new Map<string, Entry>();
  for (const m of registry?.models ?? []) {
    const refFamily = (m.modelRef ? baseFamilyById.get(m.modelRef) : undefined) ?? familyFromVendorPrefix(m.id);
    const displayName =
      isRawIdLabel(m.name, m.id) && m.modelRef && baseNameById.has(m.modelRef) ? baseNameById.get(m.modelRef)! : m.name;
    const entryId = m.modelRef ?? m.id;
    for (const id of [m.id, m.id.split('/').slice(1).join('/'), ...(m.routes ?? []).map((r) => r.modelId)]) {
      if (!id) continue;
      allowed.add(id);
      aliases.set(id, { id: entryId, name: preferDisplayLabel(aliases.get(id)?.name, displayName, id) });
      registerFamily(id, refFamily);
    }
  }
  for (const m of config?.models ?? []) {
    allowed.add(m.id);
    const existing = canonical.get(m.id);
    if (!existing || isRawIdLabel(existing.name, m.id)) setCanonical(m.id, m.name);
  }
  for (const [id, alias] of aliases) {
    const existing = canonical.get(id);
    canonical.set(id, existing && !isRawIdLabel(existing.name, id) && isRawIdLabel(alias.name, id) ? existing : alias);
  }

  const baseLower = new Map<string, Entry>();
  for (const m of registry?.baseModels ?? []) {
    const entry: Entry = { id: m.id, name: m.defaults?.name ?? m.id };
    const tail = m.id.includes('/') ? m.id.slice(m.id.indexOf('/') + 1) : '';
    for (const id of [m.id, ...(m.aliases ?? [])]) {
      allowed.add(id);
      canonical.set(id, entry);
      if (!isRawIdLabel(entry.name, id)) baseLower.set(id.toLowerCase(), entry);
    }
    if (!tail) continue;
    allowed.add(tail);
    const tailLower = tail.toLowerCase();
    if (!isRawIdLabel(entry.name, tail) && !baseLower.has(tailLower)) {
      baseLower.set(tailLower, entry);
      canonical.set(tail, entry);
    } else {
      const existing = canonical.get(tail);
      if (!existing || isRawIdLabel(existing.name, tail) || existing.name === entry.name) canonical.set(tail, entry);
    }
  }
  for (const m of registry?.localModels?.models ?? []) {
    allowed.add(m.id);
    setCanonical(m.id, m.name);
  }

  const canonicalLower = new Map<string, Entry>();
  for (const [id, entry] of canonical) {
    if (isRawIdLabel(entry.name, id)) continue;
    const lower = id.toLowerCase();
    if (!canonicalLower.has(lower)) canonicalLower.set(lower, entry);
  }
  for (const [lower, entry] of baseLower) canonicalLower.set(lower, entry);

  const supplementalLower = new Map<string, Entry>();
  for (const [id, entry] of supplemental) {
    const lower = id.toLowerCase();
    if (!isRawIdLabel(entry.name, id) && !supplementalLower.has(lower)) supplementalLower.set(lower, entry);
  }
  for (const [id, entry] of supplemental) {
    if (isRawIdLabel(entry.name, id) || PAREN_VARIANT_SUFFIX.test(entry.name)) continue;
    const stripped = stripGatewayHost(id).replace(/^[^/]+\//, (m) => (vendors.has(m.slice(0, -1).toLowerCase()) ? '' : m));
    if (!stripped || stripped === id || stripped.includes('/')) continue;
    const lower = stripped.toLowerCase();
    if (!supplementalLower.has(lower) && !isRawIdLabel(entry.name, stripped)) supplementalLower.set(lower, entry);
  }

  const candidateOptions: CandidateOptions = { vendors, hosts };
  const candidatesFor = (raw: string) => buildNormalizedCandidates(raw, candidateOptions);

  const lookupSupplemental = (candidates: readonly string[]): Entry | undefined => {
    let parenFallback: Entry | undefined;
    for (const cand of candidates) {
      const hit = supplementalLower.get(cand.toLowerCase());
      if (!hit) continue;
      if (!PAREN_VARIANT_SUFFIX.test(hit.name)) return hit;
      parenFallback ??= hit;
    }
    return parenFallback;
  };

  const resolveEntry = (raw: string): { entry: Entry; match: ModelIdentityMatch } | undefined => {
    const directBase = baseLower.get(raw.toLowerCase());
    if (directBase) return { entry: directBase, match: 'catalog' };
    const direct = canonical.get(raw);
    const { primary, secondary } = candidatesFor(raw);
    if (direct && !isRawIdLabel(direct.name, raw)) {
      for (const cand of primary) {
        const hit = baseLower.get(cand.toLowerCase());
        if (hit) return { entry: hit, match: 'catalog' };
      }
      return { entry: direct, match: 'catalog' };
    }
    for (const group of [primary, secondary]) {
      for (const cand of group) {
        const hit = baseLower.get(cand.toLowerCase());
        if (hit) return { entry: hit, match: 'catalog' };
      }
      for (const cand of group) {
        const hit = canonicalLower.get(cand.toLowerCase());
        if (hit) return { entry: hit, match: 'catalog' };
      }
    }
    const publicHit = lookupSupplemental(primary) ?? lookupSupplemental(secondary);
    if (publicHit) return { entry: publicHit, match: 'public' };
    if (!allowed.has(raw)) return undefined;
    if (direct) return { entry: direct, match: 'catalog' };
    const exactPublic = supplemental.get(raw);
    return exactPublic ? { entry: exactPublic, match: 'public' } : undefined;
  };

  const normalizeFamily = (family: string | undefined): string | undefined => {
    if (!family) return undefined;
    const normalized = family.trim().toLowerCase();
    if (!normalized) return undefined;
    return familyLabels.has(normalized) ? normalized : OTHER_FAMILY;
  };

  const familyOf = (name: string | undefined): string | undefined => {
    const key = name?.trim().toLowerCase();
    if (!key) return undefined;
    return familyLabels.has(key) ? key : vendorFamily.get(key) ?? groupFamily.get(key);
  };

  const inferFamily = (raw: string, displayName: string | undefined): string => {
    const lower = raw.trim().toLowerCase();
    if (!lower || lower === UNKNOWN_FAMILY) return UNKNOWN_FAMILY;
    if (lower === OTHER_FAMILY || lower === 'byok') return OTHER_FAMILY;
    const exact = idFamily.get(lower);
    if (exact) return exact;
    if (!ORG_BYOK_PREFIX.test(raw)) {
      const direct = familiesLower.get(lower);
      if (direct) return direct;
      const { primary, secondary } = candidatesFor(raw);
      for (const cand of [...primary, ...secondary]) {
        const hit = familiesLower.get(cand.toLowerCase());
        if (hit) return hit;
      }
    }
    const combined = `${lower} ${(displayName ?? '').toLowerCase()}`;
    for (const f of compiled) {
      if (f.vendors.some((v) => lower.startsWith(`${v}/`)) || f.patterns.some((p) => p.test(combined))) return f.id;
    }
    return OTHER_FAMILY;
  };

  const resolveFamily = (raw: string, displayName: string | undefined, options: ResolveModelOptions | undefined): string => {
    const lower = raw.toLowerCase();
    const hint = normalizeFamily(options?.familyHint);
    const explicitHint = hint !== undefined && hint !== UNKNOWN_FAMILY && hint !== OTHER_FAMILY ? hint : undefined;
    if (!lower || lower === UNKNOWN_FAMILY) return UNKNOWN_FAMILY;
    if (lower === OTHER_FAMILY || lower === 'byok') {
      return explicitHint ?? (lower === OTHER_FAMILY && options?.source ? sourceFamily.get(options.source) : undefined) ?? OTHER_FAMILY;
    }
    const inferred = inferFamily(raw, displayName);
    if (explicitHint === MIXED_FAMILY && inferred !== CINDY_FAMILY) return MIXED_FAMILY;
    if (inferred !== OTHER_FAMILY) return inferred;
    return explicitHint ?? (options?.source ? sourceFamily.get(options.source) : undefined) ?? OTHER_FAMILY;
  };

  const resolve = (rawModel: string, options?: ResolveModelOptions): ModelIdentity => {
    const raw = rawModel.trim();
    const lower = raw.toLowerCase();
    if (!raw || lower === UNKNOWN_FAMILY) {
      return { raw, kind: 'unknown', id: UNKNOWN_FAMILY, family: UNKNOWN_FAMILY, known: false, match: 'none' };
    }
    if (SENTINEL_IDS.has(lower)) {
      const family = resolveFamily(raw, undefined, options);
      return { raw, kind: lower === 'byok' ? 'byok' : 'custom', id: lower, family, known: false, match: 'none' };
    }
    const hit = ORG_BYOK_PREFIX.test(raw) ? undefined : resolveEntry(raw);
    const family = resolveFamily(raw, hit?.entry.name, options);
    if (!hit) {
      const kind = ORG_BYOK_PREFIX.test(raw) ? 'private' : 'model';
      return { raw, kind, id: raw, family, known: false, match: family === OTHER_FAMILY ? 'none' : 'family' };
    }
    const name = own(nameMerges, hit.entry.name) ?? hit.entry.name;
    return { raw, kind: 'model', id: hit.entry.id, name, family, known: true, match: hit.match };
  };

  return {
    resolve,
    family: (rawModel, options) => resolve(rawModel, options).family,
    familyLabel: (family) => familyLabels.get(family) ?? familyLabels.get(OTHER_FAMILY) ?? family,
    families: () => familyDefs.map((f) => ({ id: f.id, label: f.label })),
    isKnownFamily: (family) => family !== undefined && familyLabels.has(family),
    normalizeFamily,
    familyOf,
  };
}
