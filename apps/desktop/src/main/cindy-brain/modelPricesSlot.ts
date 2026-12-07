import { modelPriceQuoteCandidates, providerReferencePriceQuote } from '../../shared/modelPriceQuote.js';
import type { ModelPriceQuote } from '../../shared/regionalMoney.js';
import type { ModelRegistry } from '@cindy/model-providers';
import {
  GHOST_MODEL_PRICES_MAX_LOOKUPS,
  GHOST_MODEL_PRICES_SOURCE,
  normalizeGhostModelPriceModels,
  type GhostModelPriceEntry,
  type GhostModelPriceQuote,
  type GhostModelPricesSnapshot,
} from '@cindy/plugin-protocol';

export const MODEL_PRICES_SERVER = 'model-prices';
/** Wire contract SSOT lives in `@cindy/plugin-protocol`; these aliases keep the desktop spelling. */
export type PluginModelPriceQuote = GhostModelPriceQuote;
export type PluginModelPriceEntry = GhostModelPriceEntry;
export type PluginModelPricesSnapshot = GhostModelPricesSnapshot;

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
 * 投影层：把公开 registry 参考价层 (`getActiveCatalog().modelRegistry`) 展开成
 * `@cindy/plugin-protocol` 的 `GhostModelPrice*` wire 契约。刻意不经过
 * `getReferenceModelPricing`：那一层融合了 BYOK 用户连接自带价与 `user-override`
 * 手动覆盖价，属于用户配置数据，不应出仓。
 *
 * 同一条 modelId 在不同引擎（claude-code / codex）下可以有不同价目，所以每条
 * 报价带 `agents`：只列这份价目在其下被确认的引擎，订阅方按自己手上的引擎选。
 */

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
/**
 * 报价索引：`byModel` 按小写 modelId 分桶；`routeModelIds` 保留每个 provider 的路由
 * id 声明序，供宿主 `modelPriceQuoteCandidates` 做家族别名回落（它取声明序首条
 * 作为服务端策展的当前家族，顺序本身就是语义，不能丢）。
 */
interface QuoteIndex {
  byModel: Map<string, PluginModelPriceQuote[]>;
  routeModelIds: Map<string, string[]>;
  /** 目录里遇到过的全部 providerId（含被投影排除的，如 `xd`）：provider 提示
   * 是否命中目录的判据用——被排除 provider 的限定请求不能当成未知前缀剥掉，
   * 否则会拿别家价目冒充。 */
  knownProviders: Set<string>;
  /** 目录里声明了 route、但此快照 `at` 无活跃价的 modelId（小写）。解析层需要
   * 「模型存在但此刻无价」的事实：否则剥离 key 回退会拿兄弟 route 的价目冒充
   * 该模型——unpriced 必须保持 unpriced。 */
  unpricedModelIds: Map<string, Set<string>>;
}

function collectQuotes(
  registry: ModelRegistry | null | undefined,
  at: string,
): QuoteIndex {
  const index: QuoteIndex = { byModel: new Map(), routeModelIds: new Map(), knownProviders: new Set(), unpricedModelIds: new Map() };
  if (!registry) return index;
  for (const entry of registry.models ?? []) {
    for (const route of entry.routes ?? []) {
      const providerId = route.providerId;
      const modelId = route.modelId;
      if (!providerId || !modelId) continue;
      index.knownProviders.add(providerId);
      // XD/Cindy AI 的售价只认登录账号对应的 Gateway /models 响应；公共 registry
      // 只提供用户自带 API/OAuth 的参考价，不能让离线目录伪装成 XD 售价。
      if (providerId === 'xd') {
        // 被排除 provider 的 route 也记入 unpriced 声明：`xd/gpt-5.5` 的限定请求
        // 必须保持 unpriced，不得让剥离 key 回退吃别家的价。
        const unpriced = index.unpricedModelIds.get(providerId) ?? new Set<string>();
        unpriced.add(modelId.toLowerCase());
        index.unpricedModelIds.set(providerId, unpriced);
        continue;
      }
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
        if (!quote) {
          // 参考价是可选/日期范围的：route 在目录里真实存在，只是这个快照没有
          // 活跃价。记进 unpriced 声明，不产报价条目。
          const unpriced = index.unpricedModelIds.get(providerId) ?? new Set<string>();
          unpriced.add(modelId.toLowerCase());
          index.unpricedModelIds.set(providerId, unpriced);
          continue;
        }
        const projected = projectQuote(providerId, modelId, [], quote);
        const key = priceSignatureOfProjection(projected);
        const hit = grouped.get(key);
        if (hit) hit.agents.add(resolution.label);
        else grouped.set(key, { quote: projected, agents: new Set([resolution.label]) });
      }
      // 记下声明序（同一 provider/modelId 多 route 只记一次，保持首次出现位置）。
      const declared = index.routeModelIds.get(providerId) ?? [];
      if (!declared.includes(modelId)) declared.push(modelId);
      index.routeModelIds.set(providerId, declared);
      const bucketKey = modelId.toLowerCase();
      const bucket = index.byModel.get(bucketKey) ?? [];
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
      index.byModel.set(bucketKey, bucket);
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
  const names = normalizeGhostModelPriceModels(models);
  const index = collectQuotes(registry, at);
  const entries = names.map<PluginModelPriceEntry>((name) => {
    const separator = name.indexOf('/');
    // `provider/model` 写法：优先 provider 精确命中；只剥最外一层前缀
    // （`a/b/c` → `b/c`），避免把多层模型名削成尾段后串号。
    const providerHint = separator > 0 ? name.slice(0, separator) : '';
    const bare = separator > 0 ? name.slice(separator + 1) : '';
    // 先按完整 key 查：原样，以及只剥最外一层前缀（`a/b/c` → `b/c`；剥后的 `b/c`
    // 可能本身就是目录里的 modelId，不能再往下剥，否则多层模型名会被削成尾段串号）。
    const keys = bare ? [name, bare] : [name];
    // 再在每个 key 上跑宿主的 provider 级回落（`chatgpt/` 前缀、Claude 日期尾 wire id、
    // 家族别名）——全部来自 `modelPriceQuoteCandidates`，与 `getModelPriceQuote` 是
    // 同一份判法。那份规则只看 provider 不看模型名，所以必须按 provider 逐个求候选；
    // 带 provider 提示时只在提示命中的报价里解析，提示未命中目录就如实报未收录。
    const hint = providerHint.toLowerCase();
    const hintedProviders = [...index.knownProviders].filter(
      (providerId) => providerId.toLowerCase() === hint,
    );
    // provider 提示命中目录 → 只在命中的 provider 里解析；提示未命中（如 `x/vendor/glm-5.3-flash`
    // 的 `x`）→ 退回全 provider，让 `vendor/glm-5.3-flash` 作为整串 modelId 仍可命中。
    const providers =
      hintedProviders.length > 0 ? hintedProviders : [...index.routeModelIds.keys()];
    const restrict = hintedProviders.length > 0;
    let hits: PluginModelPriceQuote[] = [];
    // 同一份报价可能经多个 key 候选命中（如 `chatgpt/gpt-5.5`：宿主候选剥掉
    // `chatgpt/` 后命中 `gpt-5.5`，下一个 key `gpt-5.5` 又命中同一份）。聚合
    // 按报价身份去重——但身份必须含 providerId：裸名解析会聚合多个 provider
    // 的报价，两家同价也不该互吞（插件需要知道自己的路由也有价）；同 provider
    // 同签名的重复候选 key 才被合并（收集层已保证桶内同签名唯一）。seen 是
    // entry 级的，modelId 在 entry 内恒定，不必进键。
    const seen = new Set<string>();
    const dedupe = (quotes: PluginModelPriceQuote[]) =>
      quotes.filter((quote) => {
        const signature =
          quote.providerId.toLowerCase() + '\u0000' + priceSignatureOfProjection(quote);
        if (seen.has(signature)) return false;
        seen.add(signature);
        return true;
      });
    // 完整 key 已命中的 provider 不再尝试剥离 key：斜杠可能本身就是 modelId 的一
    // 部分（`Pro/Qwen/Qwen2.5-7B-Instruct`），完整名与剥后名在目录里是两条不同价目
    // 的 route，双双命中会让同一 provider 返回两条报价，provider-only 取价出现歧义。
    // 剥离 key 只为「完整名查无此模型」的 provider 服务（`x/vendor/glm-5.3-flash`）。
    const exactMatched = new Set<string>();
    for (const key of keys) {
      for (const providerId of providers) {
        if (key !== keys[0] && exactMatched.has(providerId)) continue;
        const candidates = modelPriceQuoteCandidates(providerId, key, index.routeModelIds.get(providerId));
        for (const candidate of candidates) {
          const found = (index.byModel.get(candidate.toLowerCase()) ?? [])
            .filter((quote) => quote.providerId === providerId);
          const fresh = dedupe(found);
          // 完整 key 的候选命中「声明了 route 但此快照无价」也算精确命中：
          // 该模型保持 unpriced，不得让剥离 key 的兄弟 route 价目冒充
          // （`CompanyA/ModelX` 无活跃价时不该继承 `ModelX` 的价）。
          if (
            key === keys[0] &&
            (index.unpricedModelIds.get(providerId)?.has(candidate.toLowerCase()) ?? false)
          ) {
            exactMatched.add(providerId);
          }
          if (fresh.length === 0) continue;
          if (key === keys[0]) exactMatched.add(providerId);
          hits = restrict ? fresh : [...hits, ...fresh];
          break;
        }
      }
      // 提示命中目录时第一个命中的 key 即止；否则把所有 key、所有 provider 的报价
      // 聚合返回，调用方才能按自己实际使用的连接取价。
      if (hits.length > 0 && restrict) break;
    }
    return { model: name, quotes: sortQuotes(hits) };
  });
  return { ok: true, snapshot: { ok: true, at, source: GHOST_MODEL_PRICES_SOURCE, quotes: entries } };
}
