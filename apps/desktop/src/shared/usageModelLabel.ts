import { isCodexGatewayWireModel, stripCodexGatewayWirePrefix } from '@cindy/model-providers/classification';
import { modelPriceQuoteCandidates } from './modelPriceQuote.js';
import { BYOK_PREFIX, MODEL_CONTEXT_WINDOW_SUFFIX, modelCandidates, publicUsagePolicyModel } from './usageModelIdentity.js';

interface UsageModelEntry {
  id: string;
  name?: string;
}

function localModelId(raw: string): string {
  return raw.trim().replace(/#billing=(?:api|subscription)$/, '').replace(BYOK_PREFIX, '').toLowerCase();
}

function canonicalModelId(id: string, mode: 'aliases' | 'all'): string {
  let key = id;
  for (const candidate of modelCandidates([id], mode)) key = candidate;
  return key;
}

// Normalize route aliases and spelling without collapsing separately registered editions.
export function usageModelIdentity(raw: string): string {
  return canonicalModelId(localModelId(raw), 'aliases');
}

/** Routes retain the selected window, while native usage receipts use the base pricing model. */
export function usageModelSelection(raw: string | null | undefined) {
  const id = localModelId(raw ?? '');
  const discounted = isCodexGatewayWireModel(id);
  const window = id.match(MODEL_CONTEXT_WINDOW_SUFFIX)?.[0] ?? '';
  const baseId = stripCodexGatewayWirePrefix(id).replace(MODEL_CONTEXT_WINDOW_SUFFIX, '');
  const model = canonicalModelId(baseId, 'aliases');
  const stable = model.startsWith('claude-') ? modelPriceQuoteCandidates('anthropic', model)[1] : undefined;
  const usageId = discounted ? `codex/${model}` : model;
  return {
    routeId: usageId + window,
    routeLabel: formatCanonicalModel(model + window),
    usageId,
    servingUsageId: model,
    stableUsageId: stable && (discounted ? `codex/${stable}` : stable),
    usageLabel: formatCanonicalModel(model),
    discounted,
  };
}

export function createUsageModelResolver(entries: Iterable<UsageModelEntry>) {
  const known = new Set<string>();
  const names = new Map<string, string>();
  for (const { id, name } of entries) {
    const key = usageModelIdentity(id);
    if (!key) continue;
    known.add(key);
    const label = name?.trim();
    if (label && label !== id && !names.has(key)) names.set(key, label);
  }
  const cache = new Map<string, { model: string; modelLabel?: string }>();
  return (raw: string) => {
    const cached = cache.get(raw);
    if (cached) return cached;
    const id = localModelId(raw);
    const identity = canonicalModelId(id, 'aliases');
    const model = known.has(identity) ? identity : publicUsagePolicyModel(known, id) ?? canonicalModelId(id, 'all');
    const modelLabel = names.get(model) ?? (known.has(model) ? formatCanonicalModel(model) : undefined);
    const result = { model, ...(modelLabel ? { modelLabel } : {}) };
    if (cache.size < 4096) cache.set(raw, result);
    return result;
  };
}

/** Local fallback for models that have no name in the current catalog. */
export function formatModelShort(id: string): string {
  if (typeof id !== 'string' || !id.trim()) return id;
  return formatCanonicalModel(canonicalModelId(localModelId(id), 'all')) || id;
}

/** Cost rows already have separate amounts, so retain edition suffixes without a catalog lookup. */
export function formatItemizedUsageModelLabel(id: string): string {
  return formatCanonicalModel(usageModelIdentity(id)) || id;
}

function formatCanonicalModel(model: string): string {
  const claude = /^claude-(opus|sonnet|haiku|fable|mythos)(?:-([0-9]+)(?:[-.]([0-9]+))?)?/.exec(model);
  if (claude) {
    const [prefix, family, major, minor] = claude;
    const variant = model.slice(prefix.length);
    return family[0].toUpperCase() + family.slice(1) + (major ? ' ' + major + (minor ? '.' + minor : '') : '') + variant;
  }
  if (model.startsWith('gpt-')) return model.toUpperCase();
  const brands = [
    ['gemini', 'Gemini'], ['deepseek', 'DeepSeek'], ['grok', 'Grok'], ['glm', 'GLM'],
    ['kimi', 'Kimi'], ['mimo', 'MiMo'], ['minimax', 'MiniMax'],
  ] as const;
  for (const [prefix, label] of brands) {
    if (!model.startsWith(prefix + '-')) continue;
    const variant = model.slice(prefix.length + 1).replace(/(^|-)([a-z])/g, (_, space, letter) =>
      (space ? ' ' : '') + letter.toUpperCase());
    return label + ' ' + variant;
  }
  return model;
}
