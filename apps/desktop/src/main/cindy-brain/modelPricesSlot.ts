import type { ModelPriceQuote, ModelPricingCatalog } from '../../shared/regionalMoney.js';
import { getReferenceModelPricing } from '../usage/referenceModelPricingCore.js';

/**
 * 插件沙箱的模型参考价只读通道（host.call('model-prices', 'quote', { models })）。
 *
 * 数据是宿主当前活跃目录的完整报价集——模型目录参考价、连接自带价、BYOK 价与用户覆盖价，
 * 与设置页「估算价值」同一正本；不含任何用户内容、凭证或目录之外的推断价。模型名 → 报价
 * 是纯匹配，不产生副作用，因此在已批准安装身份校验（handlePluginHostToolRequest 的
 * `current()` 门）之外不再要求宿主工具组审批。
 *
 * 投影只含基线价（input/output/cacheRead/cacheCreate）；长上下文分段价与 priority 档
 * 暂不投影，消费方需要时应显式扩展本投影而不是自行解释目录内部结构。
 */

export const MODEL_PRICES_SERVER = 'model-prices';
const MODEL_PRICES_TOOL = 'quote';
const MAX_MODELS = 64;
const MAX_MODEL_NAME_LENGTH = 128;

export type PluginModelPriceQuote = {
  providerId: string;
  modelId: string;
  currency: string;
  source: ModelPriceQuote['source'];
  approximate: boolean;
  inputPerMtok: number;
  outputPerMtok: number;
  cacheReadPerMtok: number | null;
  cacheCreatePerMtok: number | null;
  cacheCreate1hPerMtok: number | null;
  costDiscount: number | null;
  currencyInferred: boolean;
};

export type PluginModelPricesResult =
  | { ok: true; at: string; quotes: Record<string, PluginModelPriceQuote[]>; unmatched: string[] }
  | { ok: false; errorCode: string };

const AGENT_KEY_SEPARATOR = '\u0000';

export function resolvePluginModelPrices(
  tool: string,
  rawArgs: Record<string, unknown>,
  referenceModelPricing?: () => ModelPricingCatalog,
): { isError: false; content: Array<{ type: 'text'; text: string }> } {
  if (tool !== MODEL_PRICES_TOOL) return modelPricesFailure('UNKNOWN_TOOL');
  const requested = normalizeRequestedModels(rawArgs.models);
  let catalog: ModelPricingCatalog;
  try {
    catalog = referenceModelPricing?.() ?? getReferenceModelPricing();
  } catch {
    // 目录暂不可用（冷启动/刷新中）按空结果诚实返回，不抛错阻塞调用方。
    catalog = {};
  }
  const index = buildBareModelNameIndex(catalog);
  const quotes: Record<string, PluginModelPriceQuote[]> = {};
  const unmatched: string[] = [];
  for (const name of requested) {
    const hits = index.get(name) ?? index.get(tailAfterLastSlash(name));
    if (!hits || hits.length === 0) {
      unmatched.push(name);
      continue;
    }
    quotes[name] = hits
      .slice()
      .sort((a, b) => a.providerId.localeCompare(b.providerId))
      .map((hit) => projectQuote(hit.providerId, hit.quote));
  }
  return {
    isError: false,
    content: [{ type: 'text', text: JSON.stringify({ ok: true, at: new Date().toISOString(), source: 'model-registry', quotes, unmatched }) }],
  };
}

function modelPricesFailure(errorCode: string) {
  return {
    isError: false as const,
    content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, errorCode }) }],
  };
}

function normalizeRequestedModels(raw: unknown): string[] {
  const requested: string[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(raw)) return requested;
  for (const item of raw.slice(0, MAX_MODELS)) {
    if (typeof item !== 'string') continue;
    const name = item.trim().toLowerCase();
    if (!name || name.length > MAX_MODEL_NAME_LENGTH || seen.has(name)) continue;
    seen.add(name);
    requested.push(name);
  }
  return requested;
}

function tailAfterLastSlash(name: string): string {
  const slash = name.lastIndexOf('/');
  return slash >= 0 ? name.slice(slash + 1) : '';
}

/** 目录键是 `modelId` 或 `modelId\u0000agent`；按裸模型名（去 agent 档）建索引。 */
function buildBareModelNameIndex(catalog: ModelPricingCatalog): Map<string, Array<{ providerId: string; quote: ModelPriceQuote }>> {
  const index = new Map<string, Array<{ providerId: string; quote: ModelPriceQuote }>>();
  for (const [providerId, bucket] of Object.entries(catalog)) {
    if (!bucket || typeof bucket !== 'object') continue;
    for (const [entryKey, quote] of Object.entries(bucket)) {
      if (!quote || typeof quote !== 'object') continue;
      const nul = entryKey.indexOf(AGENT_KEY_SEPARATOR);
      const bare = (nul >= 0 ? entryKey.slice(0, nul) : entryKey).trim().toLowerCase();
      if (!bare) continue;
      const hits = index.get(bare) ?? [];
      hits.push({ providerId, quote });
      index.set(bare, hits);
    }
  }
  return index;
}

function projectQuote(providerId: string, quote: ModelPriceQuote): PluginModelPriceQuote {
  return {
    providerId,
    modelId: quote.modelId,
    currency: quote.currency,
    source: quote.source,
    approximate: quote.approximate === true,
    inputPerMtok: finiteOrZero(quote.inputPerMtok),
    outputPerMtok: finiteOrZero(quote.outputPerMtok),
    cacheReadPerMtok: finiteOrNull(quote.cacheReadPerMtok),
    cacheCreatePerMtok: finiteOrNull(quote.cacheCreatePerMtok),
    cacheCreate1hPerMtok: finiteOrNull(quote.cacheCreate1hPerMtok),
    costDiscount: finiteOrNull(quote.costDiscount),
    currencyInferred: quote.currencyInferred === true,
  };
}

function finiteOrZero(value: unknown): number {  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}
