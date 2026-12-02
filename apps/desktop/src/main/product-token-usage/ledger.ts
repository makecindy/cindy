import { createHmac } from 'node:crypto';
import { BUNDLED_CATALOG, PROVIDER_MODEL_CATALOG, type Catalog } from '@cindy/model-providers';
import type { DbClient } from '../localDb/client/DbClient.js';
import { decodeAcpLedgerModel, MODEL_FAMILY_RE, normalizeHarness, PLUGIN_SOURCE_RE } from './dimensions.js';

export type Counts = [number, number, number, number];
export type ModelFamily = string;
const KNOWN_MODEL_FAMILIES = new Set([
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
  'mistral', 'amazon', 'cohere', 'stepfun', 'baichuan', 'yi', 'perplexity',
  'microsoft', 'ibm', 'poolside', 'iflytek',
]);
const FAMILY_ALIASES: Readonly<Record<string, string>> = {
  claude: 'anthropic', 'anthropic-claude': 'anthropic',
  gpt: 'openai', codex: 'openai', chatgpt: 'openai',
  gemini: 'google', 'x-ai': 'xai', 'x-ai-grok': 'xai', grok: 'xai',
  'deepseek-ai': 'deepseek', alibaba: 'qwen', 'z-ai': 'glm', zhipu: 'glm', 'zai-org': 'glm',
  moonshotai: 'kimi', moonshot: 'kimi', bytedance: 'seed', 'bytedance-seed': 'seed',
  tencent: 'hunyuan', xiaomi: 'mimo', xiaomimimo: 'mimo', 'meta-llama': 'meta',
  mistralai: 'mistral', '01-ai': 'yi',
};
function canonicalFamily(raw?: string): string | undefined {
  const key = raw?.trim().toLowerCase();
  if (key && MODEL_FAMILY_RE.test(key)) return Object.hasOwn(FAMILY_ALIASES, key) ? FAMILY_ALIASES[key] : key;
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
  harness: string;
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
  /^(?:chatgpt|codex|x-ai|x-ai-grok|xai|anthropic-claude|anthropic|openai|google|deepseek-ai|deepseek|z-ai|zhipu|zai-org|moonshotai|moonshot|minimax|qwen|alibaba|bytedance-seed|bytedance|tencent|xiaomimimo|xiaomi|meta-llama|meta|nvidia|mistralai|mistral|cohere|amazon|stepfun|baichuan|01-ai|perplexity|microsoft|ibm|poolside|iflytek)\//i;

const TRAILING_VERSION_OR_TIER = /(?:-(?:20\d{6}|\d{4})|:(?:free|thinking|fast|beta|batch|auto))$/i;
const MODEL_ID_TRANSFORMS = [
  [/\[\d+[km]\]$/i, ''],
  [/^x-ai\//i, 'xai/'],
  [/^(?:global|us|eu|jp|au|ap)\./i, ''],
  [/^(?:anthropic|meta|amazon|cohere|mistral|deepseek|ai21|twelvelabs|writer)\./i, ''],
  [/^(?:@cf\/|workers-ai\/(?:@cf\/)?|accounts\/fireworks\/(?:models|routers)\/)/i, ''],
  [VENDOR_ID_PREFIX, ''],
  [/-(?:minimal|low|medium|high|xhigh|max|ultra)$/i, ''],
  [TRAILING_VERSION_OR_TIER, ''],
  [/-v\d+(?::\d+)?$/i, ''],
  [/(claude-(?:opus|sonnet|haiku|fable|mythos)-\d+)\.(\d+)/i, '$1-$2'],
  [/v(\d+)p(\d+)/i, 'v$1.$2'],
] as const;
const LAST_RESORT_TIER = /-(?:fast|ultrafast|spot|thinking)$/i;
const BYOK_PREFIX = /^byok-[^/]+\//i;

interface PublicCatalogIndex {
  sources: Set<string>;
  models: Map<string, string>;
  modelsLower: Map<string, string>;
  exactRoutes: Map<string, string>;
  registeredModels: Map<string, string>;
  families: Map<string, string | null>;
  publicFamilies: Set<string>;
}

function addCatalogToIndex(catalog: Catalog, index: PublicCatalogIndex) {
  const { sources, models, exactRoutes, registeredModels, families, publicFamilies } = index;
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
  const baseFamilies = new Map<string, string>();
  const groupFamilies = new Map<string, string | null>();
  const baseAliases = new Map<string, string | null>();
  function associate(target: Map<string, string | null>, key: string, family: string) {
    const lower = key.toLowerCase();
    target.set(lower, target.has(lower) && target.get(lower) !== family ? null : family);
  }
  for (const base of registry?.baseModels ?? []) {
    for (const alias of [base.id, ...(base.aliases ?? []), base.id.split('/').at(-1)!]) {
      associate(baseAliases, alias, base.id);
    }
    const prefix = base.id.includes('/') ? canonicalFamily(base.id.split('/')[0]) : undefined;
    if (!prefix) continue;
    baseFamilies.set(base.id.toLowerCase(), prefix);
    publicFamilies.add(prefix);
    if (base.defaults.group) associate(groupFamilies, base.defaults.group, prefix);
  }
  for (const base of registry?.baseModels ?? []) {
    const group = canonicalFamily(base.defaults.group);
    const groupFamily = group ? groupFamilies.get(base.defaults.group!.trim().toLowerCase()) : undefined;
    const family = baseFamilies.get(base.id.toLowerCase()) ??
      (groupFamily === undefined && group && KNOWN_MODEL_FAMILIES.has(group) ? group : groupFamily);
    if (!family) continue;
    baseFamilies.set(base.id.toLowerCase(), family);
    for (const alias of [base.id, ...(base.aliases ?? [])]) associate(families, alias, family);
  }
  const routeAliases = new Map<string, string>();
  for (const m of registry?.models ?? []) {
    const family = m.modelRef ? baseFamilies.get(m.modelRef.toLowerCase()) : undefined;
    for (const alias of [
      m.id,
      m.id.split('/').slice(1).join('/'),
      ...m.routes.map((r) => r.modelId),
    ]) {
      if (!alias) continue;
      const prior = routeAliases.get(alias);
      routeAliases.set(alias, prior && prior !== m.id ? alias : m.id);
      if (family) associate(families, alias, family);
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
    families: new Map(),
    publicFamilies: new Set(KNOWN_MODEL_FAMILIES),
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

function* modelCandidates(initial: string[]): Iterable<string> {
  const limit = 128;
  const queue = new Set(initial);
  let visited = 0;
  for (const candidate of queue) {
    if (!candidate) continue;
    if (visited++ >= limit) return;
    yield candidate;
    for (const [pattern, replacement] of MODEL_ID_TRANSFORMS) {
      queue.add(candidate.replace(pattern, replacement));
    }
  }
}

export function publicModel(raw: string, officialCatalog: Catalog = BUNDLED_CATALOG): string {
  raw = raw.trim();
  if (!raw || raw.toLowerCase() === 'unknown') return 'unknown';
  if (BYOK_PREFIX.test(raw)) return 'byok';
  const index = getPublicIndex(officialCatalog);
  const exact = raw.toLowerCase();
  const registered = (raw !== exact && !index.exactRoutes.has(raw) && index.models.has(raw))
    ? undefined : index.registeredModels.get(exact);
  if (registered) return registered;
  const candidates = [...modelCandidates([raw])];
  let listed: string | undefined;
  for (const candidate of candidates) {
    const key = candidate.toLowerCase();
    const match = candidate === raw ? registered : index.registeredModels.get(key);
    if (match) return match;
    listed ??= index.models.get(candidate) ?? index.modelsLower.get(key);
  }
  if (listed) return listed;
  const fallback = candidates.map(candidate => candidate.replace(LAST_RESORT_TIER, ''))
    .filter((candidate, position) => candidate !== candidates[position]);
  for (const candidate of modelCandidates(fallback)) {
    const key = candidate.toLowerCase();
    const match = index.registeredModels.get(key) ?? index.models.get(candidate) ?? index.modelsLower.get(key);
    if (match) return match;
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
  const raw = trimmed.replace(BYOK_PREFIX, '');
  const prefix = canonicalFamily(raw.split(/[/.]/)[0]);
  if (prefix && KNOWN_MODEL_FAMILIES.has(prefix) && /[/.]/.test(raw)) return prefix;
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
  officialCatalog: Catalog = BUNDLED_CATALOG,
  group?: string,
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
  if (publicModelId.startsWith('cindy/')) return 'cindy';
  const index = getPublicIndex(officialCatalog);
  const unwrapped = rawModel.trim().replace(BYOK_PREFIX, '');
  const lookup = publicModelId === 'other' || publicModelId === 'byok' ? unwrapped : publicModelId;
  const knownFamily = index.families.get(lookup.toLowerCase()) ??
    index.families.get(publicModel(unwrapped, officialCatalog).toLowerCase());
  if (knownFamily) return knownFamily;
  const hint = publicModelFamilyHint(group, officialCatalog);
  return hint ?? inferPublicModelFamily(lookup);
}

export function publicModelFamilyHint(group: string | undefined, officialCatalog: Catalog): string | undefined {
  const hint = canonicalFamily(group);
  if (hint && getPublicIndex(officialCatalog).publicFamilies.has(hint)) return hint;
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
