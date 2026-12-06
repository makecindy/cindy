/**
 * sessionQuotaRouting — 智能路由归属、回退/切源提示与跨供应商任务消耗投影。
 *
 * 纯数据投影模块：把 session 的智能路由绑定、最近一次切源归因（runtimeLastRouteChange /
 * agent_switch）以及消息/账本用量整理成 QuotaHoverCard 直接渲染的精简结构。
 */

import type { TFunction } from 'i18next';
import type { UsageBillingSource, UsageCostRow } from '@cindy/maker-shared/usage-cost-details';
import type { ProviderView } from '@cindy/model-providers';
import type { ChatMessage } from '@/lib/makerChatStore';
import type { Session } from '@/lib/ccAgent.types';
import type { SessionUsageMoney } from '@/hooks/useSessionUsageMoney';
import {
  formatCompactTokens,
  formatItemizedUsageModelLabel,
  formatTurnCostMoney,
  formatTurnCostUsd,
} from '@/lib/usageFormat';
import {
  findModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupSessionBindingView,
} from '../../../shared/modelGroups';
import type { RegionalMoney } from '../../../shared/regionalMoney';
import { usageModelIdentity } from '../../../shared/usageModelLabel';

export interface QuotaHoverCardRoutingInfo {
  /** 智能路由显示名（例如「编程主力」「Anthropic」）。 */
  routeName: string;
  /** 可选选路策略短标签（例如「自动」「按顺序用」「最省钱」）。 */
  strategyLabel?: string | null;
  /** 是否开启出问题自动换源。 */
  autoSwitch?: boolean;
  /** 智能路由本次选中的供应商名（例如「Google Gemini」「Anthropic」）。 */
  providerName?: string | null;
  /** 当前模型显示名（例如「Gemini 3.1 Pro」）。 */
  modelName?: string | null;
  /** 是否为按供应商合并的路由。 */
  isSourceRoute?: boolean;
}

export interface QuotaHoverCardSwitchNotice {
  /** fallback = 配额/故障自动回退；route = 智能路由切换；manual = 手动/指令切换模型。 */
  kind: 'fallback' | 'route' | 'manual';
  /** 一句话主提示（例如「配额受限，已从 Anthropic 回退至 Google Gemini」）。 */
  summary: string;
  /** 可选补充行（例如具体模型变更，仅在主提示未涵盖时显示）。 */
  detail?: string | null;
}

export interface QuotaHoverCardProviderUsageSegment {
  key: string;
  /** current = 当前供应商/模型；previous = 上一个供应商/模型；earlier = 更早来源（可折叠汇总）。 */
  role: 'current' | 'previous' | 'earlier';
  /** 当前分段代表「供应商」还是同供应商下的「模型」切换。 */
  scope: 'provider' | 'model';
  /** 供应商名或模型名。 */
  label: string;
  /** 可选次级模型名（按供应商分组时用于补充显示具体模型）。 */
  sublabel?: string | null;
  /** 格式化后的费用/价值（如 "$0.42" 或 "$0.42 + ¥1.20"）。 */
  costText?: string | null;
  /** 金额是否为订阅价值估算。 */
  costIsEstimate?: boolean;
  /** 格式化后的 token 数量（如 "128K"）。 */
  tokensText?: string | null;
  /** 在本任务中的占比（0–100），用于绘制比例微条。 */
  sharePercent?: number | null;
  /** 刚切换过来、当前供应商尚未产生已记录消耗时为 true。 */
  pending?: boolean;
  /** 当 role === 'earlier' 且合并了多个早期来源时记录来源数量。 */
  foldedCount?: number;
}

export interface QuotaHoverCardConsumptionSummary {
  totalCostText?: string | null;
  totalCostIsEstimate?: boolean;
  totalTokensText?: string | null;
  actualCostText?: string | null;
  estimatedValueText?: string | null;
  segments: QuotaHoverCardProviderUsageSegment[];
}

export interface NamedPluginEngineRef {
  key?: string | null;
  providerId?: string | null;
  name?: string | null;
}

const KNOWN_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  xai: 'xAI',
  grok: 'xAI',
  deepseek: 'DeepSeek',
  google: 'Google Gemini',
  gemini: 'Google Gemini',
  xd: 'Cindy AI',
  zhipu: 'Zhipu AI',
  glm: 'Zhipu AI',
  zai: 'Z.ai',
  kimi: 'Kimi',
  'kimi-coding': 'Kimi Coding',
  stepfun: 'StepFun',
  'stepfun-plan': 'StepFun',
  bailian: 'Bailian',
  'personal-bailian': 'Bailian',
  mimo: 'MiMo',
  'xiaomi-mimo-token-plan-cn': 'MiMo Token Plan',
  'command-code': 'Command Code',
  'opencode-go': 'OpenCode Go',
  openrouter: 'OpenRouter',
  qwen: 'Qwen',
};

interface QuotaProviderDirectory {
  providers?: readonly Pick<ProviderView, 'id' | 'name'>[];
  pluginEngines?: readonly NamedPluginEngineRef[];
}

export function resolveReadableProviderLabel(
  providerId: string | null | undefined,
  options?: QuotaProviderDirectory & { providerName?: string | null },
): string | null {
  const explicitName = options?.providerName?.trim();
  if (explicitName) return explicitName;

  const trimmedId = providerId?.trim() || '';
  if (trimmedId) {
    const matchedProvider = options?.providers?.find((p) => p.id === trimmedId);
    if (matchedProvider?.name?.trim()) return matchedProvider.name.trim();

    if (trimmedId.startsWith('acp-plugin:')) {
      const engineKey = trimmedId.slice('acp-plugin:'.length);
      const matchedEngine = options?.pluginEngines?.find(
        (e) => e.key === engineKey || e.providerId === trimmedId,
      );
      if (matchedEngine?.name?.trim()) return matchedEngine.name.trim();
    }

    const matchedEngineById = options?.pluginEngines?.find(
      (e) => e.key === trimmedId || e.providerId === trimmedId,
    );
    if (matchedEngineById?.name?.trim()) return matchedEngineById.name.trim();

    const lower = trimmedId.toLowerCase();
    if (KNOWN_PROVIDER_LABELS[lower]) return KNOWN_PROVIDER_LABELS[lower];
    for (const [prefix, label] of Object.entries(KNOWN_PROVIDER_LABELS)) {
      if (lower.startsWith(`${prefix}:`) || lower.startsWith(`${prefix}-`)) {
        return label;
      }
    }
  }

  return null;
}

export function buildQuotaRoutingInfo(input: {
  binding: ModelGroupSessionBindingView | null | undefined;
  config?: ModelGroupsConfig | null;
  providerName?: string | null;
  modelName?: string | null;
  t: TFunction;
}): QuotaHoverCardRoutingInfo | null {
  const { binding, config, providerName, modelName, t } = input;
  if (!binding) return null;
  const routeName = binding.routeName?.trim() || binding.parentName?.trim() || '';
  if (!routeName) return null;

  const matchedRoute = config ? findModelGroupRoute(config, binding.selection) : undefined;
  const strategyKey = matchedRoute?.strategy;
  const strategyLabel = strategyKey
    ? t(`modelGroups.strategy.${strategyKey}.title`, { defaultValue: '' }) || null
    : null;

  return {
    routeName,
    strategyLabel,
    autoSwitch: binding.autoSwitch === true,
    providerName: providerName?.trim() || null,
    modelName: modelName?.trim() || null,
    isSourceRoute: binding.isSourceRoute === true,
  };
}

function classifySwitchKind(
  by: string | null | undefined,
  reason: string | null | undefined,
): 'fallback' | 'route' | 'manual' {
  const normReason = (reason ?? '').toLowerCase();
  if (
    by === 'fallback' ||
    by === 'provider-group' ||
    normReason.includes('quota') ||
    normReason.includes('limit') ||
    normReason.includes('rate') ||
    normReason.includes('unavailable') ||
    normReason.includes('error') ||
    normReason.includes('overload') ||
    normReason.includes('exhaust')
  ) {
    return 'fallback';
  }
  if (by === 'model-group') {
    return 'route';
  }
  return 'manual';
}

function resolveSwitchReasonPrefix(
  kind: 'fallback' | 'route' | 'manual',
  reason: string | null | undefined,
  t: TFunction,
): string | null {
  const norm = (reason ?? '').toLowerCase();
  if (!norm || norm === 'explicit') return null;
  if (norm.includes('quota') || norm.includes('limit') || norm.includes('rate') || norm.includes('exhaust')) {
    return t('quotaCard.switchReasonQuota');
  }
  if (norm.includes('unavailable') || norm.includes('error') || norm.includes('overload') || norm.includes('fail')) {
    return t('quotaCard.switchReasonUnavailable');
  }
  if (norm.includes('image') || norm.includes('vision')) {
    return t('quotaCard.switchReasonVision');
  }
  if (norm.includes('cache')) {
    return t('quotaCard.switchReasonCacheExpired');
  }
  if (kind === 'fallback') {
    return t('quotaCard.switchReasonFallback');
  }
  return null;
}

interface QuotaSwitchEndpoint {
  providerId?: string | null;
  providerName?: string | null;
  model?: string | null;
  agentDeviceId?: string | null;
  deviceName?: string | null;
}

interface QuotaRouteChange {
  from: QuotaSwitchEndpoint;
  to: QuotaSwitchEndpoint;
  by?: string | null;
  reason?: string | null;
}

function readQuotaRouteChange(message: ChatMessage): QuotaRouteChange | null {
  if (message.systemCardType !== 'agent-switch' || !message.systemCardData) return null;
  const data = message.systemCardData;
  const text = (key: string) => {
    const value = data[key];
    return typeof value === 'string' ? value.trim() || undefined : undefined;
  };
  const endpoint = (side: 'from' | 'to'): QuotaSwitchEndpoint => ({
    providerId: text(`${side}ProviderId`),
    // Switch rows store a provider-facing name only for ACP plugin endpoints.
    providerName: text(`${side}AgentKind`) === 'acp' ? text(`${side}EngineName`) : undefined,
    model: text(`${side}Model`),
    agentDeviceId: text(`${side}AgentDeviceId`),
    deviceName: text(`${side}AgentDeviceName`),
  });
  const attribution = data.attribution as { by?: unknown; reason?: unknown } | null | undefined;
  const by = typeof attribution?.by === 'string' ? attribution.by.trim() : '';
  const reason = typeof attribution?.reason === 'string' ? attribution.reason.trim() : null;
  const legacyRebalance = !by && data.switchReason === 'quota-rebalance';
  return {
    from: endpoint('from'),
    to: endpoint('to'),
    by: by || (legacyRebalance ? 'provider-group' : 'user'),
    reason: legacyRebalance ? 'quota-rebalance' : reason,
  };
}

function resolveQuotaProvider(
  source: { providerId?: string | null; providerName?: string | null },
  directory: QuotaProviderDirectory,
) {
  const { providers, pluginEngines } = directory;
  const id = source.providerId?.trim();
  const plugin = pluginEngines?.find((engine) =>
    id && (engine.providerId === id || (engine.key && `acp-plugin:${engine.key}` === id)),
  );
  const canonicalId = plugin?.providerId?.trim() || id;
  const directoryName = providers?.find((provider) => provider.id === canonicalId)?.name ?? plugin?.name;
  const label = resolveReadableProviderLabel(canonicalId, {
    ...directory,
    providerName: directoryName || source.providerName,
  });
  if (canonicalId) return { key: `p:id:${canonicalId}`, label };
  return label ? { key: `p:name:${label.toLowerCase()}`, label } : null;
}

export function buildQuotaSwitchNotice(input: QuotaProviderDirectory & {
  lastRouteChange?: Session['runtimeLastRouteChange'] | null;
  messages?: readonly ChatMessage[];
  currentModelName?: string | null;
  t: TFunction;
}): QuotaHoverCardSwitchNotice | null {
  const { lastRouteChange, messages = [], currentModelName, t } = input;
  const lastSwitch = lastRouteChange ? undefined : messages.findLast(
    (message) => message.systemCardType === 'agent-switch' && message.systemCardData,
  );
  const change: QuotaRouteChange | null | undefined = lastRouteChange ??
    (lastSwitch ? readQuotaRouteChange(lastSwitch) : null);
  if (!change) return null;
  const { from, to, by, reason } = change;
  const fromProvider = resolveQuotaProvider(from, input);
  const toProvider = resolveQuotaProvider(to, input);
  const fromName = fromProvider?.label;
  const toName = toProvider?.label;
  const fromModel = from.model ? formatItemizedUsageModelLabel(from.model) : null;
  const toModel = to.model ? formatItemizedUsageModelLabel(to.model) : currentModelName;
  const providerChanged = fromProvider?.key !== toProvider?.key;
  const modelChanged = Boolean(fromModel && toModel && fromModel !== toModel);
  const deviceChanged = (from.agentDeviceId ?? null) !== (to.agentDeviceId ?? null);
  if (!providerChanged && !modelChanged && !deviceChanged) return null;

  const kind = classifySwitchKind(by, reason);
  const reasonPrefix = resolveSwitchReasonPrefix(kind, reason, t);
  const unknownProvider = t('quotaCard.unknownProvider');
  const fromTarget = (providerChanged ? fromName : modelChanged ? fromModel : fromName ?? fromModel) ?? unknownProvider;
  const toTarget = (providerChanged ? toName : modelChanged ? toModel : toName ?? toModel) ?? unknownProvider;

  const destination = deviceChanged && to.deviceName ? `${toTarget} · ${to.deviceName}` : toTarget;
  const baseMessage =
    kind === 'fallback'
      ? t('quotaCard.switchSummaryFallback', { from: fromTarget, to: destination })
      : kind === 'route'
        ? t('quotaCard.switchSummaryRoute', { from: fromTarget, to: destination })
        : t('quotaCard.switchSummaryManual', { from: fromTarget, to: destination });

  const summary = reasonPrefix
    ? t('quotaCard.switchSummaryWithReason', { reason: reasonPrefix, summary: baseMessage })
    : baseMessage;

  const detail =
    providerChanged && modelChanged
      ? t('quotaCard.switchModelDetail', { from: fromModel, to: toModel })
      : null;

  return { kind, summary, detail };
}

interface RawBucket {
  key: string;
  label: string;
  models: Set<string>;
  tokens: number;
  amountsByCurrency: Map<'USD' | 'CNY', { amount: number; approximate: boolean; isEstimate: boolean }>;
  lastSeenOrder: number;
}

function addMoneyToBucket(
  bucket: RawBucket,
  money: { amount: number; currency: 'USD' | 'CNY'; approximate?: boolean; kind?: 'actual-cost' | 'value-estimate' },
): void {
  if (!Number.isFinite(money.amount) || money.amount <= 0) return;
  const prev = bucket.amountsByCurrency.get(money.currency);
  const isEstimate = money.kind === 'value-estimate';
  if (prev) {
    prev.amount += money.amount;
    prev.approximate = prev.approximate || money.approximate === true || isEstimate;
    prev.isEstimate = prev.isEstimate && isEstimate;
  } else {
    bucket.amountsByCurrency.set(money.currency, {
      amount: money.amount,
      approximate: money.approximate === true || isEstimate,
      isEstimate,
    });
  }
}

function formatBucketCost(bucket: RawBucket): { text: string | null; isEstimate: boolean } {
  const entries = [...bucket.amountsByCurrency.entries()].filter(([, v]) => v.amount > 1e-9);
  if (entries.length === 0) return { text: null, isEstimate: false };
  const parts = entries.map(([currency, v]) => {
    const formatted = formatTurnCostMoney({
      amount: v.amount,
      currency,
      approximate: v.approximate,
      kind: v.isEstimate ? 'value-estimate' : 'actual-cost',
    } as RegionalMoney);
    return v.isEstimate ? formatted : v.approximate ? `≈${formatted}` : formatted;
  });
  return {
    text: parts.join(' + '),
    isEstimate: entries.every(([, v]) => v.isEstimate),
  };
}

function formatBucketSublabel(models: ReadonlySet<string>, excludeLabel?: string): string | null {
  const filtered = [...models].filter((m) => m && m !== excludeLabel);
  if (filtered.length === 0) return null;
  if (filtered.length === 1) return filtered[0];
  return `${filtered[filtered.length - 1]} +${filtered.length - 1}`;
}

function singleCurrencyTotal(bucket: RawBucket, currency: 'USD' | 'CNY'): number {
  return bucket.amountsByCurrency.get(currency)?.amount ?? 0;
}

function computeSharePercents(
  buckets: readonly RawBucket[],
  tokensComplete: boolean,
): Map<string, number> {
  const result = new Map<string, number>();
  const currencies = new Set<'USD' | 'CNY'>();
  let anyCost = false;
  let allPositiveHaveCost = true;
  for (const b of buckets) {
    const pos = [...b.amountsByCurrency.entries()].filter(([, v]) => v.amount > 1e-9);
    if (pos.length > 0) {
      anyCost = true;
      for (const [c] of pos) currencies.add(c);
    } else if (b.tokens > 0) {
      allPositiveHaveCost = false;
    }
  }

  // Only use cost as the proportional denominator when every active bucket shares a single currency.
  if (anyCost && allPositiveHaveCost && currencies.size === 1) {
    const [onlyCurrency] = [...currencies];
    const total = buckets.reduce((sum, b) => sum + singleCurrencyTotal(b, onlyCurrency), 0);
    if (total > 0) {
      for (const b of buckets) {
        result.set(b.key, Math.round((singleCurrencyTotal(b, onlyCurrency) / total) * 100));
      }
      return result;
    }
  }

  if (!tokensComplete) return result;
  const totalTokens = buckets.reduce((sum, b) => sum + b.tokens, 0);
  if (totalTokens > 0) {
    for (const b of buckets) {
      result.set(b.key, Math.round((b.tokens / totalTokens) * 100));
    }
  }
  return result;
}

function modelBucketKey(model: string | null | undefined): string | null {
  const identity = model ? usageModelIdentity(model) : '';
  return identity ? `m:${identity}` : null;
}

export function buildProviderConsumptionSummary(input: {
  messages?: readonly ChatMessage[];
  historyComplete?: boolean;
  historyCleared?: boolean;
  costDetails?: readonly UsageCostRow[] | null;
  lastRouteChange?: Session['runtimeLastRouteChange'] | null;
  currentProviderId?: string | null;
  currentProviderName?: string | null;
  currentModelId?: string | null;
  currentModelName?: string | null;
  providers?: readonly Pick<ProviderView, 'id' | 'name'>[];
  pluginEngines?: readonly NamedPluginEngineRef[];
  sessionUsage?: SessionUsageMoney | null;
  sessionTokens?: number | null;
  t: TFunction;
}): QuotaHoverCardConsumptionSummary | null {
  const {
    messages = [],
    historyComplete = true,
    historyCleared = false,
    costDetails,
    lastRouteChange,
    currentProviderId,
    currentProviderName,
    currentModelId,
    currentModelName,
    providers,
    pluginEngines,
    sessionUsage,
    sessionTokens,
    t,
  } = input;

  // The ledger and transcript exclude cleared rows while the task counters retain them.
  if (historyCleared) return null;

  const unknownSource = { key: 'p:unknown', label: t('quotaCard.unknownProvider') };
  const directory = { providers, pluginEngines };
  const providerFor = (source: { providerId?: string | null; providerName?: string | null }) => {
    const provider = resolveQuotaProvider(source, directory);
    return provider ? { key: provider.key, label: provider.label ?? unknownSource.label } : null;
  };

  const billingProviderFor = (source: UsageBillingSource) =>
    source.billingSource && source.billingSource !== 'unknown'
      ? { key: `p:billing:${source.billingSource}`, label: t(`usageCost.source.${source.billingSource}`) }
      : null;

  const currentProvider = providerFor({
    providerId: currentProviderId ?? undefined,
    providerName: currentProviderName ?? undefined,
  });
  const currentResolvedModel =
    currentModelName?.trim() || (currentModelId ? formatItemizedUsageModelLabel(currentModelId) : null);
  const prevFromChangeProvider = lastRouteChange
    ? providerFor(lastRouteChange.from)
    : null;
  const currentModelKey = modelBucketKey(currentModelId ?? lastRouteChange?.to.model ?? currentModelName);
  const prevFromChangeModelKey = modelBucketKey(lastRouteChange?.from.model);

  // Build provider-level buckets from persisted costDetails (covers full session DB history)
  // and enrich with chronological token counts + order from in-memory messages.
  const providerBuckets = new Map<string, RawBucket>();
  const modelBuckets = new Map<string, RawBucket>();
  let order = 0;

  const ensureBucket = (map: Map<string, RawBucket>, key: string, label: string): RawBucket => {
    let existing = map.get(key);
    if (!existing) {
      existing = {
        key,
        label,
        models: new Set(),
        tokens: 0,
        amountsByCurrency: new Map(),
        lastSeenOrder: ++order,
      };
      map.set(key, existing);
    } else {
      existing.lastSeenOrder = ++order;
    }
    return existing;
  };

  const addUsage = (
    source: { key: string; label: string },
    model: string | null,
    tokens: number,
    money?: RegionalMoney,
  ) => {
    const provider = ensureBucket(providerBuckets, source.key, source.label);
    provider.tokens += tokens;
    if (money) addMoneyToBucket(provider, money);

    const modelKey = modelBucketKey(model);
    if (model && modelKey) {
      const modelLabel = formatItemizedUsageModelLabel(model);
      provider.models.add(modelLabel);
      const modelBucket = ensureBucket(modelBuckets, modelKey, modelLabel);
      modelBucket.tokens += tokens;
      if (money) addMoneyToBucket(modelBucket, money);
    }
  };

  // The ledger covers the entire task. A partial transcript cannot replace it.
  const hasPersistedCostDetails = Array.isArray(costDetails) && costDetails.length > 0;
  if (!historyComplete && !hasPersistedCostDetails) return null;
  if (hasPersistedCostDetails) {
    for (const row of costDetails) {
      if (row.category !== 'conversation') continue;
      addUsage(providerFor(row) ?? billingProviderFor(row) ?? unknownSource, row.model, 0, row.money);
    }
  }

  // Only an explicit endpoint can attribute legacy receipts in its segment.
  const firstSwitch = messages.find((msg) => msg.systemCardType === 'agent-switch' && msg.systemCardData);
  const initialRouteChange = firstSwitch ? readQuotaRouteChange(firstSwitch) : null;
  let activeSegmentProvider = initialRouteChange ? providerFor(initialRouteChange.from) : null;
  let lastSwitchFromProvider: typeof activeSegmentProvider = null;
  let lastSwitchFromModelKey: string | null = null;

  for (const msg of messages) {
    const change = readQuotaRouteChange(msg);
    if (change) {
      lastSwitchFromProvider = providerFor(change.from);
      lastSwitchFromModelKey = modelBucketKey(change.from.model);
      activeSegmentProvider = providerFor(change.to);
      continue;
    }
    if (msg.role !== 'assistant' || !msg.turnUsageDetails) continue;
    const details = msg.turnUsageDetails;
    const msgProvider =
      providerFor(details) ?? activeSegmentProvider ?? billingProviderFor(details) ?? unknownSource;
    const msgModel = details.model ?? (details.models?.length === 1 ? details.models[0] : null);
    const receiptProvider = (receipt: UsageBillingSource) =>
      providerFor(receipt) ??
      (receipt.billingSource !== details.billingSource ? billingProviderFor(receipt) : null) ??
      msgProvider;

    if (details.perModelTokens?.length) {
      for (const receipt of details.perModelTokens) {
        const tokens = receipt.inputTokens + receipt.outputTokens + receipt.cacheReadTokens + receipt.cacheCreateTokens;
        if (tokens > 0) addUsage(receiptProvider(receipt), receipt.model, tokens);
      }
    } else {
      const tokens = Number.isFinite(details.totalTokens) ? Math.max(0, details.totalTokens) : 0;
      addUsage(msgProvider, msgModel, tokens);
    }

    if (hasPersistedCostDetails) continue;
    if (details.perModelCost?.length) {
      for (const receipt of details.perModelCost) {
        addUsage(receiptProvider(receipt), receipt.model, 0, receipt.money);
      }
    } else if (msg.turnMoney?.amount) {
      addUsage(msgProvider, msgModel, 0, msg.turnMoney);
    } else if (typeof msg.turnCostUsd === 'number' && msg.turnCostUsd > 0) {
      addUsage(msgProvider, msgModel, 0, {
        amount: msg.turnCostUsd,
        currency: 'USD',
        approximate: msg.turnCostIsEstimate === true,
        kind: msg.turnCostIsEstimate === true ? 'value-estimate' : 'actual-cost',
      });
    }
  }

  const effectivePrevProvider = prevFromChangeProvider ?? lastSwitchFromProvider;
  const effectivePrevModelKey = prevFromChangeModelKey ?? lastSwitchFromModelKey;

  // Decide whether to slice by provider (multi-provider / provider switch) or by model (same-provider model switch).
  const providerSwitchHappened = Boolean(
    effectivePrevProvider && currentProvider && effectivePrevProvider.key !== currentProvider.key,
  );
  const modelSwitchHappened = Boolean(
    !providerSwitchHappened && effectivePrevModelKey && currentModelKey && effectivePrevModelKey !== currentModelKey,
  );

  const useProviderScope = providerBuckets.size >= 2 || providerSwitchHappened;
  const useModelScope = !useProviderScope && (modelBuckets.size >= 2 || modelSwitchHappened);
  if (!useProviderScope && !useModelScope) {
    return null;
  }

  const scope: 'provider' | 'model' = useProviderScope ? 'provider' : 'model';
  const sourceMap = useProviderScope ? providerBuckets : modelBuckets;
  const currentLabel = useProviderScope ? currentProvider?.label : currentResolvedModel;
  const currentKey = useProviderScope ? currentProvider?.key : currentModelKey;
  const previousHintKey = useProviderScope ? effectivePrevProvider?.key : effectivePrevModelKey;

  // Ensure current bucket exists even when we JUST switched and 0 turns have completed on it yet.
  let currentBucket: RawBucket | null = currentKey ? (sourceMap.get(currentKey) ?? null) : null;
  const currentIsPending = Boolean(currentLabel && !currentBucket);
  if (currentIsPending && currentLabel && currentKey) {
    currentBucket = {
      key: currentKey,
      label: currentLabel,
      models: currentResolvedModel && useProviderScope ? new Set([currentResolvedModel]) : new Set(),
      tokens: 0,
      amountsByCurrency: new Map(),
      lastSeenOrder: ++order,
    };
  }

  const otherBuckets = [...sourceMap.values()]
    .filter((b) => b.key !== currentKey)
    .sort((a, b) => {
      if (previousHintKey) {
        if (a.key === previousHintKey) return -1;
        if (b.key === previousHintKey) return 1;
      }
      return b.lastSeenOrder - a.lastSeenOrder;
    });

  if (!currentBucket && otherBuckets.length < 2) {
    return null;
  }
  if (currentIsPending && otherBuckets.length === 0) {
    // Switched before ANY usage occurred anywhere in the session -> nothing to break down.
    return null;
  }

  const activeCurrent = currentBucket ?? otherBuckets.shift()!;
  const previousIndex = otherBuckets.findIndex((bucket) => bucket.key !== unknownSource.key);
  const previousBucket = previousIndex >= 0 ? otherBuckets.splice(previousIndex, 1)[0] : null;
  const earlierBuckets = otherBuckets;

  const displayBuckets: Array<{ bucket: RawBucket; role: 'current' | 'previous' | 'earlier'; foldedCount?: number }> = [
    { bucket: activeCurrent, role: 'current' },
  ];
  if (previousBucket) {
    displayBuckets.push({ bucket: previousBucket, role: 'previous' });
  }
  if (earlierBuckets.length === 1) {
    displayBuckets.push({ bucket: earlierBuckets[0], role: 'earlier' });
  } else if (earlierBuckets.length > 1) {
    const folded: RawBucket = {
      key: 'earlier-folded',
      label: t('quotaCard.earlierProvidersFolded', { count: earlierBuckets.length }),
      models: new Set(),
      tokens: earlierBuckets.reduce((sum, b) => sum + b.tokens, 0),
      amountsByCurrency: new Map(),
      lastSeenOrder: 0,
    };
    for (const b of earlierBuckets) {
      for (const [currency, money] of b.amountsByCurrency.entries()) {
        addMoneyToBucket(folded, {
          amount: money.amount,
          currency,
          approximate: money.approximate,
          kind: money.isEstimate ? 'value-estimate' : 'actual-cost',
        });
      }
    }
    displayBuckets.push({ bucket: folded, role: 'earlier', foldedCount: earlierBuckets.length });
  }

  const summedTokens = displayBuckets.reduce((sum, d) => sum + d.bucket.tokens, 0);
  const providerTokens = [...providerBuckets.values()].reduce((sum, bucket) => sum + bucket.tokens, 0);
  const tokensComplete = historyComplete && summedTokens === providerTokens &&
    !(typeof sessionTokens === 'number' && sessionTokens > summedTokens);
  const shares = historyComplete
    ? computeSharePercents(displayBuckets.map((d) => d.bucket), tokensComplete)
    : null;

  const segments: QuotaHoverCardProviderUsageSegment[] = displayBuckets.map(({ bucket, role, foldedCount }) => {
    const { text: costText, isEstimate: costIsEstimate } = formatBucketCost(bucket);
    const pending = role === 'current' && currentIsPending;
    return {
      key: bucket.key,
      role,
      scope,
      label: role === 'current' && currentLabel ? currentLabel : bucket.label,
      sublabel:
        scope === 'provider' && !foldedCount
          ? formatBucketSublabel(bucket.models, bucket.label)
          : null,
      costText,
      costIsEstimate,
      tokensText: tokensComplete && bucket.tokens > 0 ? formatCompactTokens(Math.floor(bucket.tokens)) : null,
      sharePercent: pending ? 0 : (shares?.get(bucket.key) ?? null),
      pending,
      ...(foldedCount ? { foldedCount } : {}),
    };
  });

  // Compute authoritative total line from sessionUsage / sessionTokens, falling back to summed buckets.
  let totalCostText: string | null = null;
  let totalCostIsEstimate = false;
  let actualCostText: string | null = null;
  let estimatedValueText: string | null = null;

  if (sessionUsage) {
    const { actualMoney, estimatedValueMoney, totalMoney, actualAmounts, estimatedAmounts } = sessionUsage;
    if (totalMoney?.amount) {
      totalCostText = formatTurnCostMoney(totalMoney);
      totalCostIsEstimate = totalMoney.kind === 'value-estimate';
    } else if (actualMoney?.amount || estimatedValueMoney?.amount) {
      const parts: string[] = [];
      if (actualAmounts?.length) {
        parts.push(...actualAmounts.map((m) => formatTurnCostMoney(m)));
      } else if (actualMoney?.amount) {
        parts.push(formatTurnCostMoney(actualMoney));
      }
      if (estimatedAmounts?.length) {
        parts.push(...estimatedAmounts.map((m) => formatTurnCostMoney(m)));
      } else if (estimatedValueMoney?.amount) {
        parts.push(formatTurnCostMoney(estimatedValueMoney));
      }
      if (parts.length) totalCostText = parts.join(' + ');
      totalCostIsEstimate = Boolean(!actualMoney?.amount && estimatedValueMoney?.amount);
    }
    if (actualMoney?.amount) {
      actualCostText = (actualAmounts?.length ? actualAmounts : [actualMoney])
        .map((m) => formatTurnCostMoney(m))
        .join(' + ');
    }
    if (estimatedValueMoney?.amount) {
      estimatedValueText = (estimatedAmounts?.length ? estimatedAmounts : [estimatedValueMoney])
        .map((m) => formatTurnCostMoney(m))
        .join(' + ');
    }
  }

  if (!totalCostText) {
    const totalBucket: RawBucket = {
      key: 'total',
      label: '',
      models: new Set(),
      tokens: 0,
      amountsByCurrency: new Map(),
      lastSeenOrder: 0,
    };
    for (const { bucket } of displayBuckets) {
      for (const [currency, money] of bucket.amountsByCurrency.entries()) {
        addMoneyToBucket(totalBucket, {
          amount: money.amount,
          currency,
          approximate: money.approximate,
          kind: money.isEstimate ? 'value-estimate' : 'actual-cost',
        });
      }
    }
    const summed = formatBucketCost(totalBucket);
    totalCostText = summed.text;
    totalCostIsEstimate = summed.isEstimate;
  }

  // Some harnesses persist receipts without contributing to the lifetime session counter.
  const recordedSessionTokens = typeof sessionTokens === 'number' && Number.isFinite(sessionTokens)
    ? sessionTokens
    : 0;
  const effectiveTokens = Math.max(recordedSessionTokens, historyComplete ? providerTokens : 0);

  return {
    totalCostText,
    totalCostIsEstimate,
    totalTokensText: effectiveTokens > 0 ? formatCompactTokens(Math.floor(effectiveTokens)) : null,
    actualCostText,
    estimatedValueText,
    segments,
  };
}

export function formatFallbackTurnCostUsd(amount: number): string {
  return formatTurnCostUsd(amount);
}
