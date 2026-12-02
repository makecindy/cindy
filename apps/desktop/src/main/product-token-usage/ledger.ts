import { createHmac } from 'node:crypto';
import { BUNDLED_CATALOG, PROVIDER_MODEL_CATALOG, type Catalog } from '@cindy/model-providers';
import type { DbClient } from '../localDb/client/DbClient.js';

export type Counts = [number, number, number, number];
export type Harness = 'claude-code' | 'codex' | 'pi' | 'auxiliary' | 'unknown';
export type ModelFamily =
  | 'anthropic'
  | 'openai'
  | 'google'
  | 'deepseek'
  | 'xai'
  | 'qwen'
  | 'glm'
  | 'minimax'
  | 'kimi'
  | 'seed'
  | 'hunyuan'
  | 'mimo'
  | 'meta'
  | 'nvidia'
  | 'cindy'
  | 'mixed'
  | 'other'
  | 'unknown';
const KNOWN_HARNESSES = new Set<string>(['claude-code', 'codex', 'pi', 'auxiliary']);
export const KNOWN_MODEL_FAMILIES = new Set<string>([
  'anthropic',
  'openai',
  'google',
  'deepseek',
  'xai',
  'qwen',
  'glm',
  'minimax',
  'kimi',
  'seed',
  'hunyuan',
  'mimo',
  'meta',
  'nvidia',
  'cindy',
  'mixed',
  'other',
  'unknown',
]);
export function normalizeHarness(raw?: string | null): Harness {
  return raw && KNOWN_HARNESSES.has(raw) ? (raw as Harness) : 'unknown';
}
export function normalizeModelFamily(raw?: string | null): ModelFamily {
  return raw && KNOWN_MODEL_FAMILIES.has(raw) ? (raw as ModelFamily) : 'unknown';
}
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
  harness: Harness;
  modelFamily: ModelFamily;
  counts: Counts;
}
export interface ContributionOptions {
  officialCatalog?: Catalog;
  magpieHints?: ReadonlyMap<string, readonly string[]>;
}

// One SQLite statement pins a consistent snapshot across both independent receipt sources.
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

const VENDOR_ID_PREFIX =
  /^(?:chatgpt|codex|x-ai|x-ai-grok|xai|anthropic-claude|anthropic|openai|google|deepseek-ai|deepseek|z-ai|zhipu|zai-org|moonshotai|moonshot|minimax|qwen|alibaba|bytedance-seed|bytedance|tencent|xiaomimimo|xiaomi|meta-llama|meta|nvidia)\//i;

const TRAILING_VERSION_OR_TIER = /(?:-(?:20\d{6}|\d{4})|:(?:free|thinking|fast|beta|batch|auto))$/i;

interface PublicCatalogIndex {
  sources: Set<string>;
  models: Map<string, string>;
  modelsLower: Map<string, string>;
}

function addCatalogToIndex(catalog: Catalog, sources: Set<string>, models: Map<string, string>) {
  for (const preset of catalog.presets ?? []) sources.add('preset:' + preset.id);
  for (const provider of catalog.providers ?? []) {
    for (const entries of Object.values(provider.models ?? {})) {
      for (const m of entries) {
        const bare = m.id.replace(/\[\d+[km]\]$/i, '');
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
      const bare = m.id.replace(/\[\d+[km]\]$/i, '');
      models.set(bare, bare);
    }
  }
  const registry = catalog.modelRegistry;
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
  for (const [alias, id] of routeAliases) models.set(alias, id);
  for (const m of registry?.baseModels ?? []) {
    for (const alias of [m.id, ...(m.aliases ?? [])]) models.set(alias, m.id);
  }
  for (const m of registry?.localModels?.models ?? []) {
    for (const variant of m.variants ?? [])
      if (variant.libraryName) models.set(variant.libraryName, m.id);
  }
}

const catalogIndexCache = new WeakMap<Catalog, PublicCatalogIndex>();
function getPublicIndex(officialCatalog: Catalog = BUNDLED_CATALOG): PublicCatalogIndex {
  const cached = catalogIndexCache.get(officialCatalog);
  if (cached) return cached;
  const sources = new Set(['xd', 'openai', 'anthropic', 'xai']);
  const models = new Map<string, string>();
  for (const [provider, entries] of Object.entries(PROVIDER_MODEL_CATALOG.providers)) {
    for (const m of entries) {
      models.set(m.id, m.id);
      models.set(provider + '/' + m.id, m.id);
    }
  }
  for (const id of BUILTIN_PUBLIC_MODELS) models.set(id, id);
  addCatalogToIndex(BUNDLED_CATALOG, sources, models);
  if (officialCatalog !== BUNDLED_CATALOG) {
    addCatalogToIndex(officialCatalog, sources, models);
  }
  const modelsLower = new Map<string, string>();
  for (const [key, canonical] of models) {
    const lower = key.toLowerCase();
    if (!modelsLower.has(lower)) modelsLower.set(lower, canonical);
  }
  const index = { sources, models, modelsLower };
  catalogIndexCache.set(officialCatalog, index);
  return index;
}

export function publicModel(raw: string, officialCatalog: Catalog = BUNDLED_CATALOG): string {
  if (!raw || raw === 'unknown') return 'unknown';
  // Organization BYOK aliases must never be unwrapped into public model IDs.
  if (/^byok-[^/]+\//i.test(raw)) return 'other';
  const index = getPublicIndex(officialCatalog);
  const bare = raw.replace(/\[\d+[km]\]$/i, '');
  const candidates: string[] = [bare];
  const normalizedXai = bare.replace(/^x-ai\//i, 'xai/');
  if (normalizedXai !== bare) candidates.push(normalizedXai);
  const stripped = bare.replace(VENDOR_ID_PREFIX, '');
  if (stripped !== bare) candidates.push(stripped);
  for (const cand of [...candidates]) {
    const withoutDateOrTier = cand.replace(TRAILING_VERSION_OR_TIER, '');
    if (withoutDateOrTier !== cand) candidates.push(withoutDateOrTier);
  }
  for (const cand of candidates) {
    const exact = index.models.get(cand);
    if (exact) return exact;
  }
  for (const cand of candidates) {
    const ci = index.modelsLower.get(cand.toLowerCase());
    if (ci) return ci;
  }
  return 'other';
}

export function inferPublicModelFamily(rawModel: string): ModelFamily {
  const trimmed = rawModel.trim().toLowerCase();
  if (!trimmed || trimmed === 'unknown') return 'unknown';
  if (trimmed === 'other') return 'other';
  if (trimmed === 'auto' || trimmed.startsWith('cindy/')) return 'cindy';
  // Strip org BYOK namespace prefix before local stem inspection so an org slug
  // can never falsely match a public family. Only the closed enum ever leaves the device.
  const raw = trimmed.replace(/^byok-[^/]+\//, '');
  if (
    raw.startsWith('anthropic/') ||
    raw.startsWith('anthropic-claude/') ||
    /(?:^|[/._-])(claude|opus|sonnet|haiku|fable|mythos)(?:$|[/._\s-])/.test(raw)
  ) {
    return 'anthropic';
  }
  if (
    raw.startsWith('openai/') ||
    raw.startsWith('chatgpt/') ||
    raw.startsWith('codex/') ||
    raw.startsWith('codex-') ||
    /(?:^|[/._-])(gpt|chatgpt|codex|o[134](?:-mini|-pro)?|text-embedding)(?:$|[/._\s-])/.test(raw)
  ) {
    return 'openai';
  }
  if (
    raw.startsWith('google/') ||
    /(?:^|[/._-])(gemini|gemma|antigravity|lyria|deep-research)(?:$|[/._\s-])/.test(raw)
  ) {
    return 'google';
  }
  if (raw.startsWith('deepseek/') || raw.startsWith('deepseek-ai/') || raw.includes('deepseek')) {
    return 'deepseek';
  }
  if (
    raw.startsWith('xai/') ||
    raw.startsWith('x-ai/') ||
    raw.startsWith('x-ai-grok/') ||
    /(?:^|[/._-])grok(?:$|[/._\s-])/.test(raw)
  ) {
    return 'xai';
  }
  if (raw.startsWith('qwen/') || /(?:^|[/._-])qwen/.test(raw)) {
    return 'qwen';
  }
  if (
    raw.startsWith('z-ai/') ||
    raw.startsWith('zai-org/') ||
    raw.startsWith('zhipu') ||
    /(?:^|[/._-])glm(?:$|[/._\s-])/.test(raw)
  ) {
    return 'glm';
  }
  if (raw.startsWith('minimax/') || raw.includes('minimax')) {
    return 'minimax';
  }
  if (
    raw.startsWith('moonshot/') ||
    raw.startsWith('moonshotai/') ||
    raw.startsWith('moonshot-kimi') ||
    /(?:^|[/._-])(kimi|k2(?:\.\d+)?|k3(?:\.\d+)?)(?:$|[/._\s-])/.test(raw)
  ) {
    return 'kimi';
  }
  if (
    raw.startsWith('bytedance-seed/') ||
    raw.startsWith('bytedance/') ||
    /(?:^|[/._-])(doubao|seed-\d|ark-code)/.test(raw)
  ) {
    return 'seed';
  }
  if (
    raw.startsWith('tencent/') ||
    /(?:^|[/._-])(hunyuan|hy[34]|tc-code)(?:$|[/._\s-])/.test(raw)
  ) {
    return 'hunyuan';
  }
  if (
    raw.startsWith('xiaomi/') ||
    raw.startsWith('xiaomimimo/') ||
    /(?:^|[/._-])mimo(?:$|[/._\s-])/.test(raw)
  ) {
    return 'mimo';
  }
  if (raw.startsWith('nvidia/') || raw.includes('nemotron')) {
    return 'nvidia';
  }
  if (
    raw.startsWith('meta/') ||
    raw.startsWith('meta-llama/') ||
    /(?:^|[._/])meta\.llama[34](?:$|[-._/])/.test(raw) ||
    /(?:^|[/._-])(llama|muse)(?:$|[/._\s-])/.test(raw)
  ) {
    return 'meta';
  }
  return 'other';
}

function mapMagpieOwnerToFamily(rawOwner: string): ModelFamily | undefined {
  const owner = rawOwner.trim().toLowerCase();
  if (!owner) return undefined;
  if (/^magpie(?:$|[._-])/.test(owner)) return 'mixed';
  if (/^(?:anthropic|claude)(?:$|[._-])/.test(owner)) return 'anthropic';
  if (/^(?:openai|chatgpt|codex)(?:$|[._-])/.test(owner)) return 'openai';
  if (/^(?:google|gemini|vertex(?:ai)?)(?:$|[._-])/.test(owner)) return 'google';
  if (/^deepseek(?:$|[._-])/.test(owner)) return 'deepseek';
  if (/^(?:x-?ai|grok)(?:$|[._-])/.test(owner)) return 'xai';
  if (/^(?:qwen|dashscope|bailian|alibaba)(?:$|[._-])/.test(owner)) return 'qwen';
  if (/^(?:zhipu|z-?ai|zai-org|bigmodel|glm)(?:$|[._-])/.test(owner)) return 'glm';
  if (/^minimax(?:$|[._-])/.test(owner)) return 'minimax';
  if (/^(?:moonshot(?:ai)?|kimi)(?:$|[._-])/.test(owner)) return 'kimi';
  if (/^(?:bytedance(?:-seed)?|volcengine|doubao|seed)(?:$|[._-])/.test(owner)) return 'seed';
  if (/^(?:tencent|hunyuan)(?:$|[._-])/.test(owner)) return 'hunyuan';
  if (/^(?:xiaomi(?:mimo)?|mimo)(?:$|[._-])/.test(owner)) return 'mimo';
  if (/^(?:meta(?:-llama)?)(?:$|[._-])/.test(owner)) return 'meta';
  if (/^nvidia(?:$|[._-])/.test(owner)) return 'nvidia';
  return undefined;
}

export function resolveModelFamily(
  rawModel: string,
  publicModelId: string,
  magpieOwners?: readonly string[],
): ModelFamily {
  if (publicModelId === 'unknown') return 'unknown';
  if (publicModelId === 'auto') return 'cindy';
  if (magpieOwners?.length) {
    const families = new Set<ModelFamily>();
    for (const owner of magpieOwners) {
      const mapped = mapMagpieOwnerToFamily(owner);
      if (mapped === 'mixed') return 'mixed';
      if (mapped) families.add(mapped);
    }
    if (families.size > 1) return 'mixed';
    if (families.size === 1) return [...families][0]!;
  }
  if (publicModelId !== 'other') return inferPublicModelFamily(publicModelId);
  return inferPublicModelFamily(rawModel);
}

function digest(secret: string, parts: string[]) {
  return createHmac('sha256', Buffer.from(secret, 'hex'))
    .update(JSON.stringify(parts))
    .digest('hex');
}
function cellKey(secret: string, row: LedgerRow) {
  const harness = normalizeHarness(row.harness);
  // Keep legacy 5-tuple keys for migrated 'unknown' rows so upgrading never replays prior totals.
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
  const model = publicModel(row.model, officialCatalog);
  const magpieOwners =
    row.provider === 'preset:magpie'
      ? opts?.magpieHints?.get(row.model.trim().toLowerCase())
      : undefined;
  return {
    day: row.day,
    reporter: digest(grant.secret, ['reporter', row.day]),
    cell,
    source: index.sources.has(row.provider)
      ? row.provider
      : row.provider === 'unknown'
        ? 'unknown'
        : 'other',
    billing: ['cindy-ai', 'subscription', 'provider'].includes(row.billing)
      ? row.billing
      : 'unknown',
    model,
    harness: normalizeHarness(row.harness),
    modelFamily: resolveModelFamily(row.model, model, magpieOwners),
    counts: delta,
  };
}
