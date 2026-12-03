import { providerReferencePriceQuote } from '../../shared/modelPriceQuote.js';
import type { ModelPriceQuote } from '../../shared/regionalMoney.js';
import type { ModelRegistry } from '@cindy/model-providers';

export const MODEL_PRICES_SERVER = 'model-prices';
const MAX_MODEL_LOOKUPS = 64;

/**
 * Engines with their own tariff in the public registry. The registry stores the
 * engine dimension on the route (`route.agents`); `pi` is resolved
 * engine-agnostically by the pricing layer (Pi routes dynamically by
 * provider/model, see `providerReferencePriceQuote`), so it is projected from
 * the agent-less resolution.
 */
const ENGINE_AGENTS = ['claude-code', 'codex'] as const;
type EngineAgent = (typeof ENGINE_AGENTS)[number];
const PI_AGENT = 'pi';

/**
 * 投影给插件的报价形态。正本只取公开 registry 参考价层
 * (`getActiveCatalog().modelRegistry`)，刻意不经过 `getReferenceModelPricing`：
 * 那一层融合了 BYOK 用户连接自带价与 `user-override` 手动覆盖价，属于用户配置
 * 数据，不应出仓。
 *
 * 同一条 modelId 在不同引擎（claude-code / codex）下可以有不同价目，所以每条
 * 报价带 `agents`：只列这份价目在其下被确认的引擎，订阅方按自己手上的引擎选。
 */
export interface PluginModelPriceQuote {
  providerId: string;
  modelId: string;
  /**
   * 该价目适用的引擎：`claude-code` / `codex` 来自 route.agents；`pi` 表示
   * 引擎无关解析（Pi 按 provider/模型路由，目录不按引擎档限制）。同一
   * provider+模型若各引擎价目相同，会合并成一条并列出全部引擎。
   */
  agents: string[];
  currency: string;
  source: 'provider-reference';
  approximate: boolean;
  inputPerMtok: number | null;
  outputPerMtok: number | null;
  cacheReadPerMtok: number | null;
  cacheCreatePerMtok: number | null;
  cacheCreate1hPerMtok: number | null;
  /**
   * Context-length bands declared by the route. `minInputTokens` is inclusive and
   * `maxInputTokens` exclusive; omitted prices inherit the baseline fields above.
   * A caller pricing a long-context run must apply these instead of the baseline.
   */
  inputTokenPriceBands: Array<{
    minInputTokens: number;
    maxInputTokens: number | null;
    inputPerMtok: number | null;
    outputPerMtok: number | null;
    cacheReadPerMtok: number | null;
    cacheCreatePerMtok: number | null;
    cacheCreate1hPerMtok: number | null;
  }> | null;
  /** Declared fast/priority tariff; missing fields make that variant unpriceable. */
  priority: {
    inputPerMtok: number | null;
    outputPerMtok: number | null;
    cacheReadPerMtok: number | null;
    cacheCreatePerMtok: number | null;
    cacheCreate1hPerMtok: number | null;
    inputTokenPriceBands: PluginModelPriceQuote['inputTokenPriceBands'];
  } | null;
}

export interface PluginModelPriceEntry {
  /** 查询名（已小写）。 */
  model: string;
  /** 命中的公开参考价，按 providerId 排序；空数组＝目录未收录。 */
  quotes: PluginModelPriceQuote[];
}

export interface PluginModelPricesSnapshot {
  ok: true;
  at: string;
  source: 'model-registry';
  quotes: PluginModelPriceEntry[];
}

/**
 * 价目身份：同一份价目在不同引擎下命中时合并成一条。分档价与快/优先档也计入
 * 身份——只带基线而丢掉分档的报价不是同一份价目。
 */
/**
 * 价目身份。只按投影后的形态计算：投影会把 `undefined` 归一成显式 `null`、补齐
 * 分档字段，若另用一份基于原始报价的签名，同一个价目会因为两边的归一化差异被判
 * 成两份（合并失效、跨 route 重复）。
 */
function priceSignatureOfProjection(quote: PluginModelPriceQuote): string {
  return [
    quote.currency,
    quote.inputPerMtok ?? '',
    quote.outputPerMtok ?? '',
    quote.cacheReadPerMtok ?? '',
    quote.cacheCreatePerMtok ?? '',
    quote.cacheCreate1hPerMtok ?? '',
    quote.approximate ? 'approx' : 'exact',
    JSON.stringify(quote.inputTokenPriceBands),
    JSON.stringify(quote.priority),
  ].join('|');
}

function projectQuote(
  providerId: string,
  modelId: string,
  agents: string[],
  quote: ModelPriceQuote,
): PluginModelPriceQuote {
  const numberOrNull = (value: number | undefined | null) =>
    typeof value === 'number' ? value : null;
  const bandsOrNull = (
    bands: ModelPriceQuote['inputTokenPriceBands'],
  ): PluginModelPriceQuote['inputTokenPriceBands'] => {
    if (!Array.isArray(bands) || bands.length === 0) return null;
    return bands.map((band) => ({
      minInputTokens: band.minInputTokens,
      maxInputTokens: numberOrNull(band.maxInputTokens),
      inputPerMtok: numberOrNull(band.inputPerMtok),
      outputPerMtok: numberOrNull(band.outputPerMtok),
      cacheReadPerMtok: numberOrNull(band.cacheReadPerMtok),
      cacheCreatePerMtok: numberOrNull(band.cacheCreatePerMtok),
      cacheCreate1hPerMtok: numberOrNull(band.cacheCreate1hPerMtok),
    }));
  };
  const priority = quote.priority
    ? {
        inputPerMtok: numberOrNull(quote.priority.inputPerMtok),
        outputPerMtok: numberOrNull(quote.priority.outputPerMtok),
        cacheReadPerMtok: numberOrNull(quote.priority.cacheReadPerMtok),
        cacheCreatePerMtok: numberOrNull(quote.priority.cacheCreatePerMtok),
        cacheCreate1hPerMtok: numberOrNull(quote.priority.cacheCreate1hPerMtok),
        inputTokenPriceBands: bandsOrNull(quote.priority.inputTokenPriceBands),
      }
    : null;
  return {
    providerId,
    modelId,
    agents,
    currency: quote.currency,
    source: 'provider-reference',
    approximate: quote.approximate !== false,
    inputPerMtok: numberOrNull(quote.inputPerMtok),
    outputPerMtok: numberOrNull(quote.outputPerMtok),
    cacheReadPerMtok: numberOrNull(quote.cacheReadPerMtok),
    cacheCreatePerMtok: numberOrNull(quote.cacheCreatePerMtok),
    cacheCreate1hPerMtok: numberOrNull(quote.cacheCreate1hPerMtok),
    inputTokenPriceBands: bandsOrNull(quote.inputTokenPriceBands),
    priority,
  };
}

/**
 * 目录索引：modelId（小写） -> 该模型的公开参考价，按引擎展开。
 * 同一份价目在多个引擎下命中时合并 `agents`；价目不同则分别成条。
 */
function collectQuotes(
  registry: ModelRegistry | null | undefined,
  at: string,
): Map<string, PluginModelPriceQuote[]> {
  const index = new Map<string, PluginModelPriceQuote[]>();
  if (!registry) return index;
  for (const entry of registry.models ?? []) {
    for (const route of entry.routes ?? []) {
      const providerId = route.providerId;
      const modelId = route.modelId;
      if (!providerId || !modelId) continue;
      // XD/Cindy AI 的售价只认登录账号对应的 Gateway /models 响应；公共 registry
      // 只提供用户自带 API/OAuth 的参考价，不能让离线目录伪装成 XD 售价。
      if (providerId === 'xd') continue;
      const engineAgents: EngineAgent[] = [];
      for (const agent of route.agents ?? []) {
        if ((ENGINE_AGENTS as readonly string[]).includes(agent)) {
          engineAgents.push(agent as EngineAgent);
        }
      }
      const resolutions: Array<{ agent: EngineAgent | undefined; label: string }> = [
        ...engineAgents.map((agent) => ({ agent, label: agent as string })),
        { agent: undefined, label: PI_AGENT },
      ];
      const grouped = new Map<string, { quote: PluginModelPriceQuote; agents: Set<string> }>();
      for (const resolution of resolutions) {
        const quote = providerReferencePriceQuote(providerId, modelId, registry, {
          at,
          ...(resolution.agent ? { agent: resolution.agent } : {}),
        });
        if (!quote) continue;
        const projected = projectQuote(providerId, modelId, [], quote);
        const key = priceSignatureOfProjection(projected);
        const hit = grouped.get(key);
        if (hit) hit.agents.add(resolution.label);
        else grouped.set(key, { quote: projected, agents: new Set([resolution.label]) });
      }
      const bucketKey = modelId.toLowerCase();
      const bucket = index.get(bucketKey) ?? [];
      for (const { quote, agents } of grouped.values()) {
        // 同一 provider/模型可能分在多个 route 条目上（各自服务不同引擎），价目
        // 相同时必须合并 agents，否则查某个引擎的订阅方会看不到匹配的价目。
        const existing = bucket.find(
          (candidate) =>
            candidate.providerId === providerId &&
            priceSignatureOfProjection(candidate) === priceSignatureOfProjection(quote),
        );
        if (existing) {
          const merged = new Set([...existing.agents, ...agents]);
          existing.agents = [...merged].sort();
        } else {
          bucket.push({ ...quote, agents: [...agents].sort() });
        }
      }
      index.set(bucketKey, bucket);
    }
  }
  return index;
}

function sortQuotes(quotes: PluginModelPriceQuote[]): PluginModelPriceQuote[] {
  return [...quotes].sort(
    (a, b) => a.providerId.localeCompare(b.providerId) || a.agents.join(',').localeCompare(b.agents.join(',')),
  );
}

export function resolvePluginModelPrices(
  models: unknown,
  registry: ModelRegistry | null | undefined,
  at: string,
): { ok: true; snapshot: PluginModelPricesSnapshot } | { ok: false; error: string } {
  if (models === undefined || models === null) models = [];
  if (!Array.isArray(models)) return { ok: false, error: 'models_must_be_array' };
  // 没接上公开目录（Node Host 等未接线的宿主）时必须报不支持：回空成功会让
  // 调用方把“已收录的模型”当成“目录未收录”，比失败更糟。
  if (!registry) return { ok: false, error: 'pricing_directory_unavailable' };
  const names = models
    .slice(0, MAX_MODEL_LOOKUPS)
    .map((model) => (typeof model === 'string' ? model.trim().toLowerCase() : ''))
    .filter((model) => model.length > 0);
  const index = collectQuotes(registry, at);
  const entries = names.map<PluginModelPriceEntry>((name) => {
    const separator = name.indexOf('/');
    // `provider/model` 写法：优先 provider 精确命中；只剥最外一层前缀
    // （`a/b/c` → `b/c`），避免把多层模型名削成尾段后串号。
    const providerHint = separator > 0 ? name.slice(0, separator) : '';
    const bare = separator > 0 ? name.slice(separator + 1) : '';
    const candidates = bare ? [name, bare] : [name];
    let hits: PluginModelPriceQuote[] = [];
    for (const candidate of candidates) {
      const found = index.get(candidate) ?? [];
      if (found.length === 0) continue;
      const sameProvider = providerHint
        ? found.filter((quote) => quote.providerId.toLowerCase() === providerHint)
        : [];
      hits = sameProvider.length > 0 ? sameProvider : found;
      break;
    }
    return { model: name, quotes: sortQuotes(hits) };
  });
  return { ok: true, snapshot: { ok: true, at, source: 'model-registry', quotes: entries } };
}
