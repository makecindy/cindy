/**
 * sessionQuotaRouting — 智能路由归属、回退/切源提示与跨供应商任务消耗投影。
 *
 * 纯数据投影模块：把 session 的智能路由绑定、最近一次切源归因（runtimeLastRouteChange /
 * agent_switch）以及消息/账本用量整理成 QuotaHoverCard 直接渲染的精简结构。
 */

import type { TFunction } from 'i18next';
import {
  messageUsageCostRows,
  sumUsageAmounts,
  type UsageBillingSource,
  type UsageCostRow,
} from '@cindy/maker-shared/usage-cost-details';
import { isCindyAutoModelId, type ProviderView } from '@cindy/model-providers';
import type { ChatMessage } from '@/lib/makerChatStore';
import type { Session } from '@/lib/ccAgent.types';
import type { SessionUsageMoney } from '@/hooks/useSessionUsageMoney';
import {
  formatCompactTokens,
  formatTurnCostMoney,
  formatTurnCostUsd,
} from '@/lib/usageFormat';
import {
  findModelGroupRoute,
  type ModelGroupsConfig,
  type ModelGroupSessionBindingView,
} from '../../../shared/modelGroups';
import { PLUGIN_ENGINE_DEFAULT_MODEL, pluginEngineKeyFromProviderId, pluginEngineProviderId } from '../../../shared/pluginEngines';
import type { RegionalMoney } from '../../../shared/regionalMoney';
import { usageModelSelection } from '../../../shared/usageModelLabel';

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
  return options?.providerName?.trim() || resolveQuotaProvider({ providerId }, options ?? {})?.label || null;
}

function knownProviderLabel(id: string): string | null {
  const lower = id.toLowerCase();
  return KNOWN_PROVIDER_LABELS[lower] ?? Object.entries(KNOWN_PROVIDER_LABELS).find(([prefix]) =>
    lower.startsWith(`${prefix}:`) || lower.startsWith(`${prefix}-`),
  )?.[1] ?? null;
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
  atMs: number | null;
  modelOnly?: boolean;
  dispatchModelBoundary?: boolean;
  from: QuotaSwitchEndpoint;
  to: QuotaSwitchEndpoint;
  by?: string | null;
  reason?: string | null;
}

function switchTime(value: unknown): number | null {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : null;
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
    agentDeviceId: side === 'to' && data.toAgentDeviceId === undefined
      ? text('fromAgentDeviceId')
      : text(`${side}AgentDeviceId`),
    deviceName: text(`${side}AgentDeviceId`) ? text(`${side}AgentDeviceName`) : undefined,
  });
  const attribution = data.attribution as { at?: unknown; by?: unknown; reason?: unknown } | null | undefined;
  const by = typeof attribution?.by === 'string' ? attribution.by.trim() : '';
  const reason = typeof attribution?.reason === 'string' ? attribution.reason.trim() : null;
  const legacyRebalance = !by && data.switchReason === 'quota-rebalance';
  const from = endpoint('from');
  const to = endpoint('to');
  return {
    atMs: switchTime(attribution?.at) ?? switchTime(message.createdAt),
    modelOnly: data.modelOnly === true,
    dispatchModelBoundary: data.modelOnly === true && !attribution && !legacyRebalance &&
      !from.providerId && !to.providerId && !from.agentDeviceId && !to.agentDeviceId,
    from,
    to,
    by: by || (legacyRebalance ? 'provider-group' : 'user'),
    reason: legacyRebalance ? 'quota-rebalance' : reason,
  };
}

function dispatchRepeatsRoute(dispatch: QuotaRouteChange, route: QuotaRouteChange): boolean {
  if (!dispatch.dispatchModelBoundary || route.modelOnly) return false;
  const from = usageModelSelection(dispatch.from.model).routeId;
  const to = usageModelSelection(dispatch.to.model).routeId;
  return Boolean(from && to && from !== to &&
    from === usageModelSelection(route.from.model).routeId && to === usageModelSelection(route.to.model).routeId);
}

function latestQuotaRouteChange(
  runtime: Session['runtimeLastRouteChange'] | null | undefined,
  messages: readonly ChatMessage[],
): QuotaRouteChange | null {
  const lastIndex = messages.findLastIndex(
    (message) => message.systemCardType === 'agent-switch' && message.systemCardData,
  );
  const last = lastIndex >= 0 ? readQuotaRouteChange(messages[lastIndex]) : null;
  const previousMessage = last?.dispatchModelBoundary ? messages.findLast((message, index) =>
    index < lastIndex && message.systemCardType === 'agent-switch' && message.systemCardData,
  ) : undefined;
  const previous = previousMessage ? readQuotaRouteChange(previousMessage) : null;
  const saved = last && previous && dispatchRepeatsRoute(last, previous) ? previous : last;
  if (!runtime) return saved;

  const runtimeTime = switchTime(runtime.at);
  const live = { ...runtime, atMs: runtimeTime };
  if (!saved || saved.atMs === null) return live;
  if (runtimeTime === null) return saved;

  // Only the first dispatched boundary after the committed route can confirm that route.
  const interveningSwitch = previous && (previous.atMs === null || previous.atMs > runtimeTime);
  if (dispatchRepeatsRoute(saved, live) && !interveningSwitch) return live;

  const continuesRuntimeModel = saved.modelOnly && saved.from.model && runtime.to.model &&
    usageModelSelection(saved.from.model).routeId === usageModelSelection(runtime.to.model).routeId;
  return saved.atMs > runtimeTime || (saved.atMs === runtimeTime && continuesRuntimeModel) ? saved : live;
}

function resolveQuotaProvider(
  source: { providerId?: string | null; providerName?: string | null },
  directory: QuotaProviderDirectory,
) {
  const { providers, pluginEngines } = directory;
  const id = source.providerId?.trim();
  const savedName = source.providerName?.trim();
  if (!id) return savedName ? { key: `p:name:${savedName.toLowerCase()}`, label: savedName } : null;

  const matchingPlugin = pluginEngines?.find((engine) =>
    engine.providerId === id || (engine.key && pluginEngineProviderId(engine.key) === id),
  );
  const canonicalId = matchingPlugin?.providerId?.trim() || id;
  // A host-routed provider can borrow the base engine's display name, while its full ID owns its receipts.
  const engineKey = pluginEngineKeyFromProviderId(id);
  const engineProviderId = engineKey ? pluginEngineProviderId(engineKey) : null;
  const engineName = pluginEngines?.find((engine) =>
    engine.key === (engineKey ?? id) || (engineProviderId && engine.providerId === engineProviderId),
  )?.name?.trim();
  const label = providers?.find((provider) => provider.id === canonicalId)?.name?.trim() ||
    matchingPlugin?.name?.trim() || savedName || engineName || knownProviderLabel(canonicalId);
  return { key: `p:id:${canonicalId}`, label };
}

function savedDeviceName(deviceId: string, messages: readonly ChatMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const change = readQuotaRouteChange(messages[index]);
    if (!change) continue;
    const knownEndpoint = [change.to, change.from].find(
      (endpoint) => endpoint.agentDeviceId === deviceId && endpoint.deviceName,
    );
    if (knownEndpoint) return knownEndpoint.deviceName ?? undefined;
  }
  return undefined;
}

function quotaModelLabel(label: string, discounted: boolean, t: TFunction): string {
  return discounted ? `${label} · ${t('settings.auxiliaryModels.budget')}` : label;
}

export function buildQuotaSwitchNotice(input: QuotaProviderDirectory & {
  lastRouteChange?: Session['runtimeLastRouteChange'] | null;
  messages?: readonly ChatMessage[];
  currentModelName?: string | null;
  deviceNameFor?: (deviceId: string) => string | null;
  taskHostDeviceName?: string | null;
  t: TFunction;
}): QuotaHoverCardSwitchNotice | null {
  const { lastRouteChange, messages = [], currentModelName, deviceNameFor, taskHostDeviceName, t } = input;
  const change = latestQuotaRouteChange(lastRouteChange, messages);
  if (!change) return null;
  const { from, to, by, reason } = change;
  const fromProvider = resolveQuotaProvider(from, input);
  const toProvider = resolveQuotaProvider(to, input);
  const fromName = fromProvider?.label;
  const toName = toProvider?.label;
  const fromSelection = usageModelSelection(from.model);
  const toSelection = usageModelSelection(to.model);
  const fromModel = fromSelection.routeId ? quotaModelLabel(fromSelection.routeLabel, fromSelection.discounted, t) : null;
  const toModel = toSelection.routeId ? quotaModelLabel(toSelection.routeLabel, toSelection.discounted, t) : currentModelName;
  const providerChanged = fromProvider?.key !== toProvider?.key;
  const modelChanged = Boolean(fromModel && toModel &&
    (toSelection.routeId ? fromSelection.routeId !== toSelection.routeId : fromModel !== toModel));
  const deviceChanged = (from.agentDeviceId ?? null) !== (to.agentDeviceId ?? null);
  if (!providerChanged && !modelChanged && !deviceChanged) return null;

  const kind = classifySwitchKind(by, reason);
  const reasonPrefix = resolveSwitchReasonPrefix(kind, reason, t);
  const unknownProvider = t('quotaCard.unknownProvider');
  const fromTarget = (providerChanged ? fromName : modelChanged ? fromModel : fromName ?? fromModel) ?? unknownProvider;
  const toTarget = (providerChanged ? toName : modelChanged ? toModel : toName ?? toModel) ?? unknownProvider;

  const deviceLabel = (endpoint: QuotaSwitchEndpoint): string => {
    const id = endpoint.agentDeviceId;
    if (!id) return taskHostDeviceName ?? t('settings.devices.thisDevice');

    return endpoint.deviceName ?? savedDeviceName(id, messages) ??
      deviceNameFor?.(id) ?? t('bots.cloud.unknownDevice');
  };
  const origin = deviceChanged ? `${fromTarget} · ${deviceLabel(from)}` : fromTarget;
  const destination = deviceChanged ? `${toTarget} · ${deviceLabel(to)}` : toTarget;
  const baseMessage =
    kind === 'fallback'
      ? t('quotaCard.switchSummaryFallback', { from: origin, to: destination })
      : kind === 'route'
        ? t('quotaCard.switchSummaryRoute', { from: origin, to: destination })
        : t('quotaCard.switchSummaryManual', { from: origin, to: destination });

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
  hasConversationUsage: boolean;
  lastReceiptOrder: number;
}

interface UsageFact {
  source: { key: string; label: string };
  model: { key: string; label: string } | null;
  category: UsageCostRow['category'];
  tokens: number;
  money?: RegionalMoney;
  receiptOrder?: number;
}

function createBucket(key: string, label: string): RawBucket {
  return {
    key, label, models: new Set(), tokens: 0, amountsByCurrency: new Map(),
    hasConversationUsage: false, lastReceiptOrder: 0,
  };
}

function mergeBuckets(target: RawBucket, buckets: Iterable<RawBucket>) {
  for (const bucket of buckets) {
    target.tokens += bucket.tokens;
    for (const [currency, money] of bucket.amountsByCurrency) {
      addMoneyToBucket(target, {
        amount: money.amount,
        currency,
        approximate: money.approximate,
        kind: money.isEstimate ? 'value-estimate' : 'actual-cost',
      });
    }
  }
  return target;
}

function projectUsageBuckets(facts: readonly UsageFact[], scope: 'provider' | 'model', t: TFunction) {
  const buckets = new Map<string, RawBucket>();
  // Every fact contributes exactly once, including additional costs and missing model IDs.
  for (const fact of facts) {
    const additional = fact.category === 'additional';
    const [key, label] = scope === 'provider'
      ? [fact.source.key, fact.source.label]
      : additional ? ['additional-costs', t('usageCost.additional')]
        : [fact.model?.key ?? 'unrecorded-model', fact.model?.label ?? t('usageCost.unknownModel')];
    const bucket = buckets.get(key) ?? createBucket(key, label);
    if (!additional) {
      bucket.hasConversationUsage = true;
      bucket.lastReceiptOrder = Math.max(bucket.lastReceiptOrder, fact.receiptOrder ?? 0);
      if (scope === 'provider' && fact.model) bucket.models.add(fact.model.label);
    }
    bucket.tokens += fact.tokens;
    if (fact.money) addMoneyToBucket(bucket, fact.money);
    buckets.set(key, bucket);
  }
  return buckets;
}

function knownSessionCosts(sessionUsage: SessionUsageMoney | null) {
  if (!sessionUsage) return [];
  const actual = sessionUsage.actualAmounts?.length
    ? sessionUsage.actualAmounts
    : sessionUsage.actualMoney ? [sessionUsage.actualMoney] : [];
  const estimates = sessionUsage.estimatedAmounts?.length
    ? sessionUsage.estimatedAmounts
    : sessionUsage.estimatedValueMoney ? [sessionUsage.estimatedValueMoney] : [];
  return actual.length || estimates.length
    ? [...actual, ...estimates]
    : sessionUsage.totalMoney ? [sessionUsage.totalMoney] : [];
}

function costsByKind(amounts: readonly RegionalMoney[]) {
  return {
    actual: sumUsageAmounts(amounts.filter((money) => money.kind === 'actual-cost' && money.amount > 0)),
    estimated: sumUsageAmounts(amounts.filter((money) => money.kind === 'value-estimate' && money.amount > 0)),
  };
}

function equalAmountsByCurrency(left: readonly RegionalMoney[], right: readonly RegionalMoney[]): boolean {
  return left.length === right.length && left.every((money) => right.some(
    (candidate) => money.currency === candidate.currency && Math.abs(money.amount - candidate.amount) <= 1e-8,
  ));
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

function usageReceiptKey(fact: UsageFact): string | null {
  return fact.category === 'conversation' && fact.model && fact.receiptOrder !== undefined
    ? JSON.stringify([fact.receiptOrder, fact.source.key, fact.model.key])
    : null;
}

function attributedAmounts(facts: readonly UsageFact[]) {
  const amounts = new Map<string, number>();
  for (const fact of facts) {
    const money = fact.money;
    if (!money || money.amount <= 1e-9) continue;
    const key = JSON.stringify([fact.category, fact.source.key, fact.model?.key, money.currency, money.kind]);
    amounts.set(key, (amounts.get(key) ?? 0) + money.amount);
  }
  return amounts;
}

function equalAttributedAmounts(left: ReadonlyMap<string, number>, right: ReadonlyMap<string, number>) {
  return left.size === right.size && [...left].every(([key, amount]) => {
    const recorded = right.get(key);
    return recorded !== undefined && Math.abs(amount - recorded) <= 1e-8;
  });
}

function usageShareCoverage(facts: readonly UsageFact[], receiptPrices: readonly UsageFact[]) {
  const tokenReceipts = facts.filter((fact) => fact.tokens > 0).map(usageReceiptKey);
  const tokenKeys = new Set(tokenReceipts);
  const pairedKeys = new Set<string>();
  const pairedPrices = receiptPrices.filter((fact) => {
    const key = usageReceiptKey(fact);
    if (key === null || !tokenKeys.has(key)) return false;
    pairedKeys.add(key);
    return true;
  });
  // Ledger rows aggregate turns. Match on the receipt first, then reconcile the covered amounts.
  const covered = attributedAmounts(pairedPrices);
  const billed = attributedAmounts(facts);
  return {
    pricesCoverTokens: tokenReceipts.every((key) => key !== null && pairedKeys.has(key)) &&
      [...covered].every(([key, amount]) => amount <= (billed.get(key) ?? 0) + 1e-8),
    tokensCoverPrices: equalAttributedAmounts(covered, billed),
  };
}

function selectShareBasis(
  facts: readonly UsageFact[],
  receiptPrices: readonly UsageFact[],
  totals: RawBucket,
): ((bucket: RawBucket) => number) | null {
  const currencies = [...totals.amountsByCurrency.entries()].filter(([, value]) => value.amount > 1e-9);
  const { pricesCoverTokens, tokensCoverPrices } = usageShareCoverage(facts, receiptPrices);

  if (currencies.length === 1 && pricesCoverTokens) {
    const [[currency, price]] = currencies;
    return (bucket) => Math.round((singleCurrencyTotal(bucket, currency) / price.amount) * 100);
  }
  if (tokensCoverPrices && totals.tokens > 0) {
    return (bucket) => Math.round((bucket.tokens / totals.tokens) * 100);
  }
  return null;
}

function modelBucketKey(identity: string): string | null {
  // The usage buckets refer to serving models. Delegated selections remain valid route identities.
  return identity && identity !== 'unknown' && identity !== PLUGIN_ENGINE_DEFAULT_MODEL && !isCindyAutoModelId(identity)
    ? `m:${identity}`
    : null;
}

function areDatedModelAliases(
  first: ReturnType<typeof usageModelSelection>,
  second: ReturnType<typeof usageModelSelection>,
): boolean {
  return first.usageId === second.stableUsageId || second.usageId === first.stableUsageId;
}

function selectUsageGroups(
  facts: readonly UsageFact[],
  selected: {
    provider: UsageFact['source'] | null;
    modelId?: string | null;
    modelName?: string | null;
    modelIsDelegated?: boolean;
    historyComplete: boolean;
    discountUsageKeys: ReadonlyMap<string, string>;
  },
  transition: QuotaRouteChange | null,
  resolveProvider: (source: QuotaSwitchEndpoint) => UsageFact['source'] | null,
  t: TFunction,
) {
  const providerKey = selected.provider?.key;
  const transitionProviderKey = transition ? resolveProvider(transition.to)?.key : undefined;
  const providerDestinationMatches = Boolean(transitionProviderKey && transitionProviderKey === providerKey);
  const previousProviderKey = transition && !transition.modelOnly && providerDestinationMatches
    ? resolveProvider(transition.from)?.key
    : undefined;
  const modelProviderMatches = !transitionProviderKey || providerDestinationMatches;
  const model = usageModelSelection(selected.modelId ?? selected.modelName ?? (modelProviderMatches ? transition?.to.model : null));
  // An opaque gateway route can yield any serving model in the receipts.
  const modelKey = selected.modelIsDelegated ? null : modelBucketKey(model.usageId);
  const selectedLabel = model.routeId === model.usageId ? selected.modelName?.trim() : null;
  const modelLabel = modelKey ? quotaModelLabel(selectedLabel || model.usageLabel, model.discounted, t) : null;
  const providerGroups = projectUsageBuckets(facts, 'provider', t);
  const comparedProviderKey = previousProviderKey ?? transitionProviderKey;
  const differentRecordedConnection = providerKey?.startsWith('p:id:') && [...providerGroups.keys()].some(
    (key) => key.startsWith('p:id:') && key !== providerKey,
  );
  const differentRouteProvider = providerKey && comparedProviderKey && comparedProviderKey !== providerKey;
  if (providerGroups.size >= 2 || differentRecordedConnection || differentRouteProvider) {
    if (!selected.provider) return null;
    return {
      scope: 'provider' as const,
      groups: providerGroups,
      current: selected.provider,
      previousKey: previousProviderKey,
      modelLabel,
    };
  }

  if (!modelKey) return null;
  const transitionModelKey = modelBucketKey(usageModelSelection(transition?.to.model).usageId);
  const previousModelKey = modelProviderMatches && modelKey === transitionModelKey
    ? modelBucketKey(usageModelSelection(transition?.from.model).usageId)
    : null;
  const comparedModelKey = previousModelKey ?? transitionModelKey;
  const modelChanged = modelProviderMatches && comparedModelKey && comparedModelKey !== modelKey;
  const modelGroups = projectUsageBuckets(facts, 'model', t);
  // A gateway can report the same serving ID for full-price and discounted turns.
  // Keep the task totals when the recorded rows cannot distinguish the selected SKU.
  for (const [servingKey, discountKey] of selected.discountUsageKeys) {
    const serving = modelGroups.get(servingKey);
    if (!serving) continue;
    const discount = modelGroups.get(discountKey);
    if (!discount || (serving.tokens > 0 && discount.tokens === 0) ||
        (serving.amountsByCurrency.size > 0 && discount.amountsByCurrency.size === 0)) return null;
  }
  const hasMultipleModels = [...modelGroups.keys()].filter((key) => key.startsWith('m:')).length >= 2;
  if (!modelChanged && !hasMultipleModels) return null;

  const matchingDates = [...modelGroups.keys()].filter((key) =>
    key.startsWith('m:') && areDatedModelAliases(model, usageModelSelection(key.slice(2))),
  );
  if (matchingDates.length) {
    // Keep explicit editions separate. Only a stable selection with one attributable
    // snapshot may borrow that snapshot's bucket.
    const previousModel = usageModelSelection(transition?.from.model);
    if (!selected.historyComplete || !providerKey || !providerGroups.has(providerKey) ||
        matchingDates.length !== 1 || model.stableUsageId || modelGroups.has(modelKey) ||
        (previousModelKey && areDatedModelAliases(model, previousModel))) {
      return null;
    }
  }
  return {
    scope: 'model' as const,
    groups: modelGroups,
    current: { key: matchingDates[0] ?? modelKey, label: modelLabel },
    previousKey: previousModelKey,
    modelLabel,
  };
}

export function projectSessionQuotaUsage(input: {
  messages?: readonly ChatMessage[];
  historyComplete?: boolean;
  historyCleared?: boolean;
  historyIncludesInheritedUsage?: boolean;
  costDetails?: readonly UsageCostRow[] | null;
  lastRouteChange?: Session['runtimeLastRouteChange'] | null;
  currentProviderId?: string | null;
  currentProviderName?: string | null;
  currentModelId?: string | null;
  currentModelName?: string | null;
  currentModelIsDelegated?: boolean;
  providers?: readonly Pick<ProviderView, 'id' | 'name'>[];
  pluginEngines?: readonly NamedPluginEngineRef[];
  sessionUsage: SessionUsageMoney | null;
  sessionTokens?: number | null;
  recordedTaskTokens?: number | null;
  t: TFunction;
}): { totalTokens: number; consumptionSummary: QuotaHoverCardConsumptionSummary | null } {
  const {
    messages = [],
    historyComplete = true,
    historyCleared = false,
    historyIncludesInheritedUsage = false,
    costDetails,
    lastRouteChange,
    currentProviderId,
    currentProviderName,
    currentModelId,
    currentModelName,
    currentModelIsDelegated,
    providers,
    pluginEngines,
    sessionUsage,
    sessionTokens,
    recordedTaskTokens,
    t,
  } = input;

  // Lifetime counters and the daily task ledger overlap with each other and with chat receipts.
  const recordedSessionTokens = Math.max(0, ...[sessionTokens, recordedTaskTokens].filter(
    (tokens): tokens is number => typeof tokens === 'number' && Number.isFinite(tokens),
  ));
  const overview = { totalTokens: recordedSessionTokens, consumptionSummary: null };
  // The ledger and transcript exclude cleared rows while the task counters retain them.
  // Forked history can include receipts and cost rows owned by the parent task.
  if (historyCleared || historyIncludesInheritedUsage) return overview;

  const unknownSource = { key: 'p:unknown', label: t('quotaCard.unknownProvider') };
  const directory = { providers, pluginEngines };
  const providerFor = (source: {
    providerId?: string | null;
    providerName?: string | null;
    billingSource?: UsageBillingSource['billingSource'];
  }) => {
    const providerId = source.providerId ?? (source.billingSource === 'cindy-ai' ? 'xd' : null);
    const provider = resolveQuotaProvider({ providerId, providerName: source.providerName }, directory);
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
  const discountUsageKeys = new Map<string, string>();
  const rememberDiscountRoute = (endpoint: QuotaSwitchEndpoint | undefined) => {
    if (currentProvider?.key !== 'p:id:xd' || !endpoint?.model) return;
    const provider = providerFor(endpoint);
    if (provider && provider.key !== currentProvider.key) return;
    const model = usageModelSelection(endpoint.model);
    if (model.discounted) discountUsageKeys.set(`m:${model.servingUsageId}`, `m:${model.usageId}`);
  };
  rememberDiscountRoute({ providerId: currentProviderId, model: currentModelId });
  rememberDiscountRoute(lastRouteChange?.from);
  rememberDiscountRoute(lastRouteChange?.to);
  const tokenFacts: UsageFact[] = [];
  const receiptPrices: UsageFact[] = [];
  const receiptPricesBeforeAttribution: UsageFact[] = [];
  let recoveredPriceSource = false;
  const factModel = (id: string | null | undefined): UsageFact['model'] => {
    const model = usageModelSelection(id);
    const key = modelBucketKey(model.usageId);
    return key ? { key, label: quotaModelLabel(model.usageLabel, model.discounted, t) } : null;
  };
  // A partial transcript cannot replace the task ledger.
  const hasPersistedCostDetails = Array.isArray(costDetails) && costDetails.length > 0;
  if (!historyComplete && !hasPersistedCostDetails) return overview;
  const priceFact = (row: UsageCostRow): UsageFact => ({
    ...row,
    source: providerFor(row) ?? billingProviderFor(row) ?? unknownSource,
    model: factModel(row.model),
    tokens: 0,
  });

  // Only an explicit endpoint can attribute legacy receipts in its segment.
  const firstSwitch = messages.find((msg) =>
    msg.systemCardType === 'agent-switch' && msg.systemCardData && msg.systemCardData.modelOnly !== true,
  );
  const initialRouteChange = firstSwitch ? readQuotaRouteChange(firstSwitch) : null;
  let activeSegmentProvider = initialRouteChange ? providerFor(initialRouteChange.from) : null;

  for (const [index, msg] of messages.entries()) {
    const change = readQuotaRouteChange(msg);
    if (change) {
      rememberDiscountRoute(change.from);
      rememberDiscountRoute(change.to);
      if (!change.modelOnly) activeSegmentProvider = providerFor(change.to);
      continue;
    }
    if (msg.role !== 'assistant' || !msg.turnUsageDetails) continue;
    const receiptOrder = index + 1;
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
        if (tokens > 0) tokenFacts.push({
          source: receiptProvider(receipt), model: factModel(receipt.model), category: 'conversation', tokens, receiptOrder,
        });
      }
    } else {
      const tokens = Number.isFinite(details.totalTokens) ? Math.max(0, details.totalTokens) : 0;
      if (tokens > 0) tokenFacts.push({
        source: msgProvider, model: factModel(msgModel), category: 'conversation', tokens, receiptOrder,
      });
    }

    if (hasPersistedCostDetails && !historyComplete) continue;
    const rows = messageUsageCostRows({
      turnCost: msg.turnMoney,
      turnCostUsd: msg.turnCostUsd,
      turnCostIsEstimate: msg.turnCostIsEstimate,
      turnUsageDetails: details,
    }, msg.role);
    for (const row of rows) {
      if (row.money.amount <= 1e-9) continue;
      const original = priceFact(row);
      const source = receiptProvider(row);
      receiptPrices.push({ ...original, source, receiptOrder });
      if (hasPersistedCostDetails) {
        receiptPricesBeforeAttribution.push(original);
        recoveredPriceSource ||= source.key !== original.source.key;
      }
    }
  }

  // Reapply historical endpoints only when the complete conversation ledger is accounted for.
  // Non-conversation charges stay with their recorded attribution.
  let prices = receiptPrices;
  if (hasPersistedCostDetails) {
    const recordedPrices = (costDetails ?? []).filter((row) => row.money.amount > 1e-9).map(priceFact);
    const canRecoverLedgerSources = historyComplete && recoveredPriceSource && equalAttributedAmounts(
      attributedAmounts(receiptPricesBeforeAttribution),
      attributedAmounts(recordedPrices.filter((fact) => fact.category === 'conversation')),
    );
    prices = canRecoverLedgerSources
      ? [...receiptPrices, ...recordedPrices.filter((fact) => fact.category !== 'conversation')]
      : recordedPrices;
  }
  const facts = [...tokenFacts, ...prices];

  const observedTokens = tokenFacts.reduce((total, fact) => total + fact.tokens, 0);
  const tokensComplete = historyComplete && recordedSessionTokens <= observedTokens;
  // Some harnesses persist receipts without updating the session counter.
  overview.totalTokens = Math.max(recordedSessionTokens, historyComplete ? observedTokens : 0);

  // The task overview owns normalized money; the raw ledger can supply attribution
  // only after both agree on amounts, currencies and kinds, including while loading.
  const projectedCosts = costsByKind(facts.flatMap((fact) => fact.money ? [fact.money] : []));
  const overviewCosts = costsByKind(knownSessionCosts(sessionUsage));
  if (!equalAmountsByCurrency(projectedCosts.actual, overviewCosts.actual) ||
      !equalAmountsByCurrency(projectedCosts.estimated, overviewCosts.estimated)) return overview;

  const selection = selectUsageGroups(
    facts, {
      provider: currentProvider, modelId: currentModelId, modelName: currentModelName,
      modelIsDelegated: currentModelIsDelegated, historyComplete, discountUsageKeys,
    },
    latestQuotaRouteChange(lastRouteChange, messages), providerFor, t,
  );
  if (!selection) return overview;
  const { scope, groups: sourceMap, current: { key: currentKey, label: currentLabel }, previousKey, modelLabel } = selection;

  const recordedCurrent = sourceMap.get(currentKey);
  const hasUnassignedUsage = scope === 'model' ? sourceMap.has('unrecorded-model') :
    [...sourceMap.values()].some((bucket) => bucket.hasConversationUsage &&
      (bucket.key === unknownSource.key || bucket.key.startsWith('p:billing:')));
  if (!recordedCurrent && (!tokensComplete || sourceMap.size === 0 || hasUnassignedUsage)) return overview;
  const currentIsPending = !recordedCurrent;
  const currentBucket = recordedCurrent ?? createBucket(currentKey, currentLabel ?? unknownSource.label);
  if (currentIsPending && modelLabel && scope === 'provider') currentBucket.models.add(modelLabel);

  const otherBuckets = [...sourceMap.values()]
    .filter((b) => b.key !== currentKey)
    .sort((a, b) => b.lastReceiptOrder - a.lastReceiptOrder);

  const previousCandidates = otherBuckets.filter((bucket) =>
    bucket.hasConversationUsage && bucket.key !== unknownSource.key && bucket.key !== 'unrecorded-model',
  );
  // Grouped ledger rows carry money, without evidence of their last use.
  const [firstCandidate, secondCandidate] = previousCandidates;
  const mostRecent = !secondCandidate || (firstCandidate && firstCandidate.lastReceiptOrder > secondCandidate.lastReceiptOrder)
    ? firstCandidate : undefined;
  const previousBucket = previousCandidates.find((bucket) => bucket.key === previousKey) ?? mostRecent;
  const earlierBuckets = otherBuckets.filter((bucket) => bucket !== previousBucket);

  const displayBuckets: Array<{ bucket: RawBucket; role: 'current' | 'previous' | 'earlier'; foldedCount?: number }> = [
    { bucket: currentBucket, role: 'current' },
  ];
  if (previousBucket) displayBuckets.push({ bucket: previousBucket, role: 'previous' });
  if (earlierBuckets.length === 1) {
    displayBuckets.push({ bucket: earlierBuckets[0], role: 'earlier' });
  } else if (earlierBuckets.length > 1) {
    const folded = mergeBuckets(createBucket('earlier-folded',
      t('quotaCard.earlierProvidersFolded', { count: earlierBuckets.length })), earlierBuckets);
    displayBuckets.push({ bucket: folded, role: 'earlier', foldedCount: earlierBuckets.length });
  }

  const totals = mergeBuckets(createBucket('total', ''), displayBuckets.map(({ bucket }) => bucket));
  const shareForBucket = tokensComplete
    ? selectShareBasis(facts, receiptPrices, totals)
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
      sharePercent: pending ? 0 : (shareForBucket?.(bucket) ?? null),
      pending,
      ...(foldedCount ? { foldedCount } : {}),
    };
  });

  const { text: totalCostText, isEstimate: totalCostIsEstimate } = formatBucketCost(totals);
  const formatCosts = (amounts: readonly RegionalMoney[]) =>
    amounts.map((money) => formatTurnCostMoney(money)).join(' + ') || null;
  return {
    totalTokens: overview.totalTokens,
    consumptionSummary: {
      totalCostText,
      totalCostIsEstimate,
      totalTokensText: overview.totalTokens > 0 ? formatCompactTokens(Math.floor(overview.totalTokens)) : null,
      actualCostText: formatCosts(projectedCosts.actual),
      estimatedValueText: formatCosts(projectedCosts.estimated),
      segments,
    },
  };
}

export function formatFallbackTurnCostUsd(amount: number): string {
  return formatTurnCostUsd(amount);
}
