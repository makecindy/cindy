import { createHmac } from 'node:crypto';
import {
  BUNDLED_CATALOG,
  catalogModelIdentity,
  ORG_BYOK_PREFIX,
  PROVIDER_MODEL_CATALOG,
  stripContextWindowSuffix,
  type Catalog,
  type ModelIdentityResolver,
} from '@cindy/model-providers';
import type { DbClient } from '../localDb/client/DbClient.js';
import { decodeAcpLedgerModel, normalizeHarness, PLUGIN_SOURCE_RE } from './dimensions.js';

export type Counts = [number, number, number, number];
export type ModelFamily = string;
interface LedgerRow {
  day: string;
  provider: string;
  billing: string;
  model: string;
  harness: string;
  ordinary: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}
export interface Grant {
  secret: string;
  day: string;
  baseline: Record<string, Counts>;
  acknowledged: Record<string, string>;
}
export interface Contribution {
  day: string;
  reporter: string;
  cell: string;
  source: string;
  billing: string;
  model: string;
  harness: string;
  modelFamily: ModelFamily;
  counts: Counts;
}
export interface ContributionOptions {
  officialCatalog?: Catalog;
  magpieHints?: ReadonlyMap<string, readonly string[]>;
}

export function readLedger(db: Pick<DbClient, 'query'>, firstDay: string): Promise<LedgerRow[]> {
  return db.query<LedgerRow>(
    `SELECT day,provider,billing,model,harness,
    sum(i) ordinary,sum(o) output,sum(r) cacheRead,sum(w) cacheWrite FROM (
      SELECT day,provider,billing_source billing,model,harness,input_tokens i,output_tokens o,
        cache_read_tokens r,cache_create_tokens w FROM daily_token_attribution WHERE day >= ?
      UNION ALL SELECT date(recorded_at/1000,'unixepoch'),provider_id,
        CASE WHEN provider_id='xd' THEN 'cindy-ai' ELSE 'unknown' END,model,harness,
        coalesce(input_tokens,0),coalesce(output_tokens,0),coalesce(cache_read_tokens,0),
        coalesce(cache_create_tokens,0) FROM auxiliary_usage_receipts
        WHERE day >= date(?, '-1 day') AND recorded_at >= ?
    ) GROUP BY day,provider,billing,model,harness ORDER BY day,provider,billing,model,harness`,
    [firstDay, firstDay, Date.parse(firstDay + 'T00:00:00Z')],
  );
}

export function readAccountFirstDay(
  db: Pick<DbClient, 'query'>,
  day: string,
  startsAt: number,
  generation: string,
) {
  const end = Date.parse(day + 'T00:00:00Z') + 86400000;
  return db.query<LedgerRow>(
    `SELECT ? day,provider,billing,model,harness,
    sum(i) ordinary,sum(o) output,sum(r) cacheRead,sum(w) cacheWrite FROM (
      SELECT provider,billing,model,harness,input i,output o,cache_read r,cache_write w
      FROM token_reporting_first_day WHERE generation=?
      UNION ALL SELECT provider_id,CASE WHEN provider_id='xd' THEN 'cindy-ai' ELSE 'unknown' END,model,harness,
        coalesce(input_tokens,0),coalesce(output_tokens,0),coalesce(cache_read_tokens,0),coalesce(cache_create_tokens,0)
      FROM auxiliary_usage_receipts WHERE day >= date(?, '-1 day') AND day <= date(?, '+1 day')
        AND recorded_at >= ? AND recorded_at < ?
    ) GROUP BY provider,billing,model,harness`,
    [day, generation, day, day, startsAt, end],
  );
}

const BUILTIN_PUBLIC_MODELS = [
  'cindy/auto-review',
  'cindy/web-search',
  'codex-auto-review',
  'text-embedding-3-small',
  'text-embedding-3-large',
  'gemini-embedding-2-preview',
  'voyage/voyage-4',
  'voyage/voyage-4-large',
  'voyage/voyage-code-3',
  'voyage/voyage-context-3',
  'voyage/voyage-context-4',
] as const;

interface PublicCatalogIndex {
  sources: Set<string>;
  models: Map<string, string>;
  modelsLower: Map<string, string>;
  exactRoutes: Map<string, string>;
  registeredModels: Map<string, string>;
}

function addCatalogToIndex(catalog: Catalog, index: PublicCatalogIndex) {
  const { sources, models, exactRoutes, registeredModels } = index;
  for (const preset of catalog.presets ?? []) sources.add('preset:' + preset.id);
  for (const provider of catalog.providers ?? []) {
    for (const entries of Object.values(provider.models ?? {})) {
      for (const m of entries) {
        const bare = stripContextWindowSuffix(m.id);
        models.set(bare, bare);
      }
    }
  }
  for (const preset of catalog.presets ?? []) {
    const presetModels = [
      ...(Array.isArray(preset.models) ? preset.models : []),
      ...Object.values(preset.runtimes ?? {}).flatMap((rt) => rt?.models ?? []),
    ];
    for (const m of presetModels) {
      const bare = stripContextWindowSuffix(m.id);
      models.set(bare, bare);
    }
  }
  const registry = catalog.modelRegistry;
  const baseAliases = new Map<string, string | null>();
  for (const base of registry?.baseModels ?? []) {
    for (const alias of [base.id, ...(base.aliases ?? []), base.id.split('/').at(-1)!]) {
      const lower = alias.toLowerCase();
      baseAliases.set(lower, baseAliases.has(lower) && baseAliases.get(lower) !== base.id ? null : base.id);
    }
  }
  const routeAliases = new Map<string, string>();
  for (const m of registry?.models ?? []) {
    for (const alias of [
      m.id,
      m.id.split('/').slice(1).join('/'),
      ...m.routes.map((r) => r.modelId),
    ]) {
      if (!alias) continue;
      const prior = routeAliases.get(alias);
      routeAliases.set(alias, prior && prior !== m.id ? alias : m.id);
    }
  }
  for (const [alias, id] of routeAliases) {
    exactRoutes.set(alias, id);
    registeredModels.set(alias.toLowerCase(), id);
  }
  for (const [alias, id] of baseAliases) if (id) registeredModels.set(alias, id);
  for (const m of registry?.localModels?.models ?? []) {
    for (const variant of m.variants ?? [])
      if (variant.libraryName) registeredModels.set(variant.libraryName.toLowerCase(), m.id);
  }
}

const catalogIndexCache = new WeakMap<Catalog, PublicCatalogIndex>();
function getPublicIndex(officialCatalog: Catalog = BUNDLED_CATALOG): PublicCatalogIndex {
  const cached = catalogIndexCache.get(officialCatalog);
  if (cached) return cached;
  const index: PublicCatalogIndex = {
    sources: new Set(['xd', 'openai', 'anthropic', 'xai']),
    models: new Map(),
    modelsLower: new Map(),
    exactRoutes: new Map(),
    registeredModels: new Map(),
  };
  const { models } = index;
  for (const [provider, entries] of Object.entries(PROVIDER_MODEL_CATALOG.providers)) {
    for (const m of entries) {
      models.set(m.id, m.id);
      models.set(provider + '/' + m.id, m.id);
    }
  }
  for (const id of BUILTIN_PUBLIC_MODELS) models.set(id, id);
  addCatalogToIndex(BUNDLED_CATALOG, index);
  if (officialCatalog !== BUNDLED_CATALOG) {
    addCatalogToIndex(officialCatalog, index);
  }
  for (const [alias, model] of models) {
    const lower = alias.toLowerCase();
    if (!index.modelsLower.has(lower)) index.modelsLower.set(lower, model);
  }
  catalogIndexCache.set(officialCatalog, index);
  return index;
}

function matchPublicCatalog(index: PublicCatalogIndex, candidates: Iterable<string>): string | undefined {
  let listed: string | undefined;
  for (const candidate of candidates) {
    const key = candidate.toLowerCase();
    const exactListed = index.models.get(candidate);
    const preserveListedSpelling = candidate !== key && exactListed && !index.exactRoutes.has(candidate);
    const registered = preserveListedSpelling ? undefined : index.registeredModels.get(key);
    if (registered) return registered;
    listed ??= exactListed ?? index.modelsLower.get(key);
  }
  return listed;
}

export function publicModel(raw: string, officialCatalog: Catalog = BUNDLED_CATALOG): string {
  raw = raw.trim();
  if (!raw || raw.toLowerCase() === 'unknown') return 'unknown';
  if (ORG_BYOK_PREFIX.test(raw)) return 'byok';
  const index = getPublicIndex(officialCatalog);
  const identity = catalogModelIdentity(officialCatalog);
  for (const stripHosts of [false, true]) {
    const { aliases, primary, secondary } = identity.candidates(raw, stripHosts);
    const match = matchPublicCatalog(index, aliases) ??
      matchPublicCatalog(index, primary) ??
      matchPublicCatalog(index, secondary);
    if (match) return match;
  }
  return 'other';
}

export function publicModelFamily(model: string, officialCatalog: Catalog = BUNDLED_CATALOG): ModelFamily {
  return catalogModelIdentity(officialCatalog).resolver.family(model);
}

function classifiedFamily(family: string | undefined): ModelFamily | undefined {
  return family === 'other' || family === 'unknown' ? undefined : family;
}

function knownFamily(resolver: ModelIdentityResolver, name: string): ModelFamily | undefined {
  return classifiedFamily(resolver.familyOf(name)) ?? classifiedFamily(resolver.familyOf(name.split(/[._-]/)[0]));
}

function magpieOwnersFamily(resolver: ModelIdentityResolver, owners: readonly string[]): ModelFamily | undefined {
  const families = new Set<ModelFamily>();
  for (const raw of owners) {
    const owner = raw.trim().toLowerCase();
    if (!owner) continue;
    if (/^magpie(?:$|[._-])/.test(owner)) return 'mixed';
    const family = knownFamily(resolver, owner);
    if (family) families.add(family);
  }
  return families.size > 1 ? 'mixed' : [...families][0];
}

export function resolveModelFamily(
  rawModel: string,
  publicModelId: string,
  magpieOwners?: readonly string[],
  officialCatalog: Catalog = BUNDLED_CATALOG,
  group?: string,
): ModelFamily {
  if (publicModelId === 'unknown') return 'unknown';
  if (publicModelId === 'auto') return 'cindy';
  const { resolver } = catalogModelIdentity(officialCatalog);
  const familyHint = (magpieOwners?.length ? magpieOwnersFamily(resolver, magpieOwners) : undefined) ??
    publicModelFamilyHint(group, officialCatalog);
  const model = publicModelId === 'other' || publicModelId === 'byok'
    ? rawModel.trim().replace(ORG_BYOK_PREFIX, '')
    : publicModelId;
  return resolver.family(model, { familyHint });
}

export function publicModelFamilyHint(group: string | undefined, officialCatalog: Catalog): string | undefined {
  return group?.trim() ? classifiedFamily(catalogModelIdentity(officialCatalog).resolver.familyOf(group)) : undefined;
}

function digest(secret: string, parts: string[]) {
  return createHmac('sha256', Buffer.from(secret, 'hex'))
    .update(JSON.stringify(parts))
    .digest('hex');
}
function cellKey(secret: string, row: LedgerRow) {
  const harness = normalizeHarness(row.harness);
  return digest(
    secret,
    harness === 'unknown'
      ? ['cell', row.day, row.provider, row.billing, row.model]
      : ['cell', row.day, row.provider, row.billing, row.model, harness],
  );
}
function counts(row: LedgerRow): Counts {
  return [row.ordinary, row.output, row.cacheRead, row.cacheWrite];
}
export function newGrant(secret: string, day: string, rows: LedgerRow[]): Grant {
  return {
    secret,
    day,
    baseline: Object.fromEntries(rows.map((r) => [cellKey(secret, r), counts(r)])),
    acknowledged: {},
  };
}
export function contribution(
  grant: Grant,
  row: LedgerRow,
  opts?: ContributionOptions,
): Contribution | null {
  const cell = cellKey(grant.secret, row);
  const current = counts(row);
  const previous = grant.baseline[cell];
  const delta = current.map((n, i) => n - (previous?.[i] ?? 0)) as Counts;
  if (!delta.every((n) => Number.isSafeInteger(n) && n >= 0) || !delta.some((n) => n > 0))
    return null;
  const officialCatalog = opts?.officialCatalog ?? BUNDLED_CATALOG;
  const index = getPublicIndex(officialCatalog);
  const decoded = decodeAcpLedgerModel(row.model, row.harness);
  const model = publicModel(decoded.model, officialCatalog);
  const magpieOwners =
    row.provider === 'preset:magpie'
      ? opts?.magpieHints?.get(row.model.trim().toLowerCase())
      : undefined;
  return {
    day: row.day,
    reporter: digest(grant.secret, ['reporter', row.day]),
    cell,
    source: index.sources.has(row.provider) || PLUGIN_SOURCE_RE.test(row.provider)
      ? row.provider
      : row.provider === 'unknown'
        ? 'unknown'
        : 'other',
    billing: ['cindy-ai', 'subscription', 'provider'].includes(row.billing)
      ? row.billing
      : 'unknown',
    model,
    harness: normalizeHarness(row.harness),
    modelFamily: resolveModelFamily(decoded.model, model, magpieOwners, officialCatalog, decoded.family),
    counts: delta,
  };
}
