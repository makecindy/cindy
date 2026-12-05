/**
 * Pure zero-Electron usage history aggregation core shared between Desktop
 * (`usageHistory.ts`) and Node Host (`apps/host/src/ipc-bindings/maker-usage.ts`).
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { BUNDLED_CATALOG, type Catalog } from '@cindy/model-providers';
import { formatModelShort } from '../../shared/usageModelLabel.js';
import { usageEngineKey, type UsagePluginEngine } from '../../shared/usagePluginEngine.js';
import {
  addCompatibleRegionalMoney,
  convertMoneyForDisplay,
  normalizeRegionalMoney,
  USD_TO_CNY_FIXED_RATE,
  type MoneyCurrency,
  type MoneyEstimateReason,
  type RegionalMoney,
  zeroUsageMoney,
} from '../../shared/regionalMoney.js';
import { localDayKey } from '../localDb/dailySpend.js';
import type { DailyModelUsageRow } from '../localDb/dailyModelUsage.js';
import type { getSessionUsageSince, getUsageTaskMeta } from '../localDb/dailySessionUsage.js';
import type { Logger } from '../logger.js';
import type { ModelPricingMap } from './modelPricingCore.js';
import type { ModelPriceOverridesSnapshot } from './referenceModelPricingCore.js';
import type { PeerUsageSnapshot, PeerUsageSync, UsageDeviceSummary } from './peerUsageSync.js';
import { computePriceQuoteTurnMoney } from './turnCostCalculator.js';
import type { UsageDeviceRows } from './usageDeviceRows.js';
import { usageModelResolver } from './usageModelCatalog.js';
import {
  displayModelName,
  getSubscriptionValuePriceFor,
  isSubscriptionUsageModel,
} from './usageModelKeys.js';
import { currentLedgerCurrency } from './ledgerCurrency.js';

export {
  claudeSubscriptionUsageModelKey,
  codexApiUsageModelKey,
  codexSubscriptionUsageModelKey,
  getSubscriptionValuePriceFor,
  piSubscriptionUsageModelKey,
} from './usageModelKeys.js';

/** 活跃日判定阈值: 当日花费 ≥ $0.01 才算"用过"。 */
const ACTIVE_DAY_MIN_USD = 0.01;
/** 异常判定: 今日 > 2× 前 7 日均值 且 今日 ≥ $1 (绝对下限防 $0.10 vs $0.02 误报)。 */
const ANOMALY_FACTOR = 2;
const ANOMALY_MIN_TODAY_USD = 1;
/** 异常基线最少需要的活跃日数 (前 7 天里 < 3 天有消费 → 基线不可信, 不判异常)。 */
const ANOMALY_MIN_ACTIVE_DAYS = 3;
/** 模型拆分统计窗口 (天)。 */
export const MODEL_WINDOW_DAYS = 30;

export interface UsageHistoryDay {
  day: string;
  money: RegionalMoney;
  /** 当日 token 合计 (daily_model_usage 口径, 表上线前的历史日为 0)。 */
  tokens: number;
}

function usageAgentKind(value: string): UsageHistoryModel['agentKind'] {
  return value === 'codex' || value === 'pi' || value === 'acp' || value === 'media' || value === 'auxiliary'
    ? value
    : 'claude-code';
}

export interface UsageHistoryModel extends UsagePluginEngine {
  modelLabel?: string;
  acpMissingPrice?: boolean;
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp' | 'media' | 'auxiliary';
  model: string;
  /** SDK 实报美元 (Claude); Codex 恒 0。 */
  money: RegionalMoney;
  /** Codex: token × 价格表估算; 模型无价格条目或价格表不可用时 null。Claude 恒 null。 */
  estimatedMoney: RegionalMoney | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}

/** 每日 × 模型的一行明细 — 右栏堆叠柱状图的分段数据。 */
export interface UsageHistoryModelDay extends UsagePluginEngine {
  modelLabel?: string;
  acpHasEstimate?: boolean;
  acpMissingPrice?: boolean;
  requestCount?: number;
  source?: string;
  day: string;
  agentKind: UsageHistoryModel['agentKind'];
  model: string;
  /** 可比金额: Claude 实报 $; Codex 为价格表估算 (无价格 → 0, 只出现在图例 token 行)。 */
  money: RegionalMoney;
  /** 实际 API / gateway 计费金额。 */
  apiMoney: RegionalMoney;
  /** 订阅 token 价值估算金额。 */
  subscriptionEstimateMoney: RegionalMoney;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}

export interface UsageHistoryPayload {
  currencies?: MoneyCurrency[];
  generatedAt: number;
  /** 本地时区今日 key — renderer 所有日期推算以此为锚。 */
  todayKey: string;
  /**
   * true = 来自 main 侧持久化缓存, 后台正在刷新。
   * renderer 应先展示这份数据, 同时保留"更新中"状态并短延迟重拉。
   */
  stale?: boolean;
  /**
   * true = 本次聚合遇到 Codex 用量, 但价格表尚未就绪。
   * renderer 应延迟重拉, 避免先显示不含订阅估算的误导性 30 日图表。
   */
  estimatesPending: boolean;
  /** day >= today-windowDays 的日总额 (稀疏, 无消费日无行; renderer 补格)。 */
  days: UsageHistoryDay[];
  /** 按 modelDays 窗口返回的每日 × 模型明细 (堆叠柱状图分段用)。 */
  modelDaily: UsageHistoryModelDay[];
  /** 按 modelDays 窗口聚合的 (agentKind, model), 按可比金额降序。 */
  models: UsageHistoryModel[];
  streak: { current: number; longest: number };
  totals: {
    today: RegionalMoney;
    last30Days: RegionalMoney;
    /**
     * 近 30 天展示口径: 实际 API / gateway spend + Codex OAuth 订阅 token 价值估算。
     * 订阅估算按模型明细单独叠加, 不会把已计入 API spend 的模型行重复算入。
     */
    last30DaysWithEstimatedValue: RegionalMoney;
    /** last30DaysWithEstimatedValue - last30Days, 用于 UI 标注"含估算"。 */
    last30DaysEstimatedValue: RegionalMoney;
    /** 今日 token 合计 (input+output+cacheRead+cacheCreate, daily_model_usage 口径; 表上线后才有)。 */
    todayTokens: number;
    /** 近 30 天 token 合计 (同上口径; 0 = 还没积累出数据, renderer 据此隐藏 token 段)。 */
    last30DaysTokens: number;
  };
  anomaly: { isAnomalous: boolean; trailing7DayAvg: RegionalMoney | null };
  /**
   * 多设备范围才有: 参与合并的电脑 (含本机), 供设备选择器与「数据截至」标注。
   * 'local' 范围与旧快照缺省。
   */
  devices?: UsageDeviceSummary[];
  /** true = 正在从其它电脑读取, 结果可能还不含它们的最新数据。 */
  devicesSyncing?: boolean;
  /** 聚合时使用的跨设备数据版本 (main 内部新鲜度判断用)。 */
  peerVersion?: number;
  /** 按 modelDays 窗口返回的每日 × 任务 token (「最耗 token 的任务」按范围统计)。 */
  taskDaily?: UsageHistoryTaskDay[];
  /** taskDaily 涉及任务的元数据。 */
  tasks?: UsageHistoryTask[];
}

export type UsageHistoryDeviceScope = 'local' | 'all' | (string & {});

/** 本机任务的设备键;其它电脑的任务用它的 deviceId。 */
export const LOCAL_TASK_DEVICE = 'local';

/** 「最耗 token 的任务」的每日 × 任务一行。taskKey = `${deviceId}:${sessionId}`。 */
export interface UsageHistoryTaskDay {
  auxiliaryTokens?: number;
  day: string;
  taskKey: string;
  tokens: number;
}

export interface UsageHistoryTask {
  modelLabel?: string;
  taskKey: string;
  /** LOCAL_TASK_DEVICE 或其它电脑的 deviceId。 */
  deviceId: string;
  sessionId: string;
  title: string;
  model: string;
  providerId: string | null;
  source?: string | null;
  contextTokens: number;
  contextWindow: number;
  /** unix ms */
  lastActiveAt: number;
}

export interface UsageHistoryReadOptions {
  currency?: MoneyCurrency;
  days?: number | 'all';
  /** Model/table aggregation window. `all` is used by Settings → Usage History. */
  modelDays?: number | 'all';
  /** 设备范围, 缺省 'local'。 */
  device?: UsageHistoryDeviceScope;
  /**
   * 附带「最耗 token 的任务」数据(taskDaily / tasks)。只有设置 → 用量历史需要;首页看板
   * 每次用量变化都会刷新,不承担任务全量查询。
   */
  includeTasks?: boolean;
  /**
   * true = 事件触发的刷新, 需要绕过 10s 内存快返, 立即重新聚合 DB。
   * mount / 展开仍使用 stale-while-refresh 快路径保证首帧速度。
   */
  forceRefresh?: boolean;
}

export function usageTaskKey(deviceId: string, sessionId: string): string {
  return `${deviceId}:${sessionId}`;
}

/**
 * 合并多台设备的原始行。同一 (天, agent, 模型, 币种, 金额口径) 的模型行相加,
 * 保持与单机库一致的「每键一行」形状 —— 下游 modelDaily 与柱图按行取值, 不能出现重复键。
 * 日账按天拼接各设备的多币种金额, 折叠仍由聚合链路按账本币种完成。
 */
export function combineUsageDeviceRows(sources: readonly UsageDeviceRows[]): UsageDeviceRows {
  const spendByDay = new Map<string, RegionalMoney[]>();
  const modelByKey = new Map<string, DailyModelUsageRow>();
  for (const source of sources) {
    for (const row of source.spendDays) {
      const monies = spendByDay.get(row.day) ?? [];
      monies.push(...row.monies);
      spendByDay.set(row.day, monies);
    }
    for (const row of source.modelRows) {
      const key = [
        row.day,
        row.agentKind,
        row.model,
        row.money.currency,
        row.money.kind,
        row.source ?? '',
        row.providerId ?? '',
      ].join('\u0000');
      const existing = modelByKey.get(key);
      if (!existing) {
        modelByKey.set(key, { ...row });
        continue;
      }
      if (row.acpMissingPrice) existing.acpMissingPrice = true;
      if (row.engineName && !existing.engineName) existing.engineName = row.engineName;
      existing.money =
        addCompatibleRegionalMoney([existing.money, row.money], row.money.currency) ?? existing.money;
      if (row.requestCount !== undefined) existing.requestCount = (existing.requestCount ?? 0) + row.requestCount;
      existing.inputTokens += row.inputTokens;
      existing.outputTokens += row.outputTokens;
      existing.cacheReadTokens += row.cacheReadTokens;
      existing.cacheCreateTokens += row.cacheCreateTokens;
    }
  }
  return {
    spendDays: [...spendByDay.entries()]
      .map(([day, monies]) => ({ day, monies }))
      .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0)),
    modelRows: [...modelByKey.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0)),
    // 任务行需保留设备归属,不在这里合并 —— 由 getTaskUsageSince 按设备分别打键。
    sessionRows: [],
    tasks: [],
  };
}

/** YYYY-MM-DD → 前一天 (本地时区语义, 纯字符串进出)。 */
export function prevDayKey(dayKey: string): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const date = new Date(y, (m ?? 1) - 1, (d ?? 1) - 1);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${mm}-${dd}`;
}

/** YYYY-MM-DD → N 天前的 day key。 */
export function shiftDayKey(dayKey: string, deltaDays: number): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const date = new Date(y, (m ?? 1) - 1, (d ?? 1) + deltaDays);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${mm}-${dd}`;
}

/**
 * 连续活跃天数。activeDays 为活跃日 key 集合 (无序可重复均可)。
 * current: 从今天往回数; 今天还没消费不打断 (从昨天起算), 但昨天也断了就是 0。
 */
export function computeStreaks(
  activeDays: Iterable<string>,
  todayKey: string,
): { current: number; longest: number } {
  const set = new Set(activeDays);
  if (set.size === 0) return { current: 0, longest: 0 };

  let current = 0;
  let cursor = set.has(todayKey) ? todayKey : prevDayKey(todayKey);
  while (set.has(cursor)) {
    current += 1;
    cursor = prevDayKey(cursor);
  }

  const sorted = [...set].sort();
  let longest = 0;
  let run = 0;
  let prev: string | null = null;
  for (const day of sorted) {
    run = prev !== null && prevDayKey(day) === prev ? run + 1 : 1;
    if (run > longest) longest = run;
    prev = day;
  }
  return { current, longest };
}

/**
 * 异常检测: 今日花费 vs 前 7 个日历日 (不含今日) 的均值。
 * 缺日按 0 计入均值; 7 天里活跃日 < 3 → 基线不可信, 返回 avg=null 且不判异常。
 */
export function computeAnomaly(
  spendByDay: ReadonlyMap<string, number>,
  todayKey: string,
  thresholds: {
    activeDayMin?: number;
    anomalyMinToday?: number;
  } = {},
): { isAnomalous: boolean; trailing7DayAvg: number | null } {
  const activeDayMin = thresholds.activeDayMin ?? ACTIVE_DAY_MIN_USD;
  const anomalyMinToday = thresholds.anomalyMinToday ?? ANOMALY_MIN_TODAY_USD;
  let sum = 0;
  let activeCount = 0;
  for (let i = 1; i <= 7; i++) {
    const v = spendByDay.get(shiftDayKey(todayKey, -i)) ?? 0;
    sum += v;
    if (v >= activeDayMin) activeCount += 1;
  }
  if (activeCount < ANOMALY_MIN_ACTIVE_DAYS) {
    return { isAnomalous: false, trailing7DayAvg: null };
  }
  const avg = sum / 7;
  const today = spendByDay.get(todayKey) ?? 0;
  return {
    isAnomalous: today >= anomalyMinToday && today > ANOMALY_FACTOR * avg,
    trailing7DayAvg: avg,
  };
}

/** 聚合依赖注入。 */
export interface UsageHistoryDeps {
  getUsageCatalog?: () => Catalog;
  getAllSpendDays(): Promise<Array<{ day: string; monies: RegionalMoney[] }>>;
  getModelUsageSince(sinceDayKey: string): Promise<DailyModelUsageRow[]>;
  /** 每日 × 任务用量;缺省(旧测试替身)视为没有任务数据。 */
  getTaskUsageSince?(
    sinceDayKey: string,
  ): Promise<{ rows: UsageHistoryTaskDay[]; tasks: UsageHistoryTask[] }>;
  getGatewayModelPricing(): Promise<ModelPricingMap | null>;
  getReferenceModelPricing(): ModelPricingMap;
  /** 覆盖记录快照,一次聚合读一份——历史重合并逐行读文件会在慢盘上拖垮 Main 线程。 */
  getModelPriceOverridesSnapshot(): ModelPriceOverridesSnapshot;
  isModelPricingRefreshInFlight(): boolean;
  todayKey(): string;
}

/** 本机任务用量,按 LOCAL_TASK_DEVICE 打上设备键。 */
export function localTaskUsage(
  rows: Awaited<ReturnType<typeof getSessionUsageSince>>,
): { rows: UsageHistoryTaskDay[]; tasks: UsageHistoryTask[] } {
  return tagTaskUsage(LOCAL_TASK_DEVICE, rows);
}

export function tagTaskUsage(
  deviceId: string,
  usage: { rows: UsageDeviceRows['sessionRows']; tasks: UsageDeviceRows['tasks'] },
): { rows: UsageHistoryTaskDay[]; tasks: UsageHistoryTask[] } {
  return {
    rows: usage.rows.map((row) => ({
      day: row.day,
      taskKey: usageTaskKey(deviceId, row.sessionId),
      tokens: row.tokens,
      ...(row.auxiliaryTokens !== undefined ? { auxiliaryTokens: row.auxiliaryTokens } : {}),
    })),
    tasks: usage.tasks.map((task) => ({
      ...task,
      taskKey: usageTaskKey(deviceId, task.sessionId),
      deviceId,
    })),
  };
}

export function normalizeWindowDays(
  value: number | 'all' | undefined,
  fallback: number,
): number | 'all' {
  if (value === 'all') return 'all';
  return Math.min(366, Math.max(1, Math.floor(value ?? fallback)));
}

export function normalizeDeviceScope(
  value: UsageHistoryDeviceScope | undefined,
): UsageHistoryDeviceScope {
  return value && value.length > 0 ? value : 'local';
}

export function usageTaskModelLabel(
  resolve: ReturnType<typeof usageModelResolver>,
  raw: string,
): string {
  const { model, modelLabel } = resolve(raw);
  return modelLabel ?? formatModelShort(model);
}

/** 聚合主体 (deps 注入版, 供桌面、Host 与单测共用)。 */
export async function readUsageHistoryWith(
  deps: UsageHistoryDeps,
  opts?: UsageHistoryReadOptions,
): Promise<UsageHistoryPayload> {
  const windowDays = normalizeWindowDays(opts?.days, 140);
  const modelWindowDays = normalizeWindowDays(opts?.modelDays, MODEL_WINDOW_DAYS);
  const todayKey = deps.todayKey();

  const [spendDayRows, , pricing] = await Promise.all([
    deps.getAllSpendDays(),
    // Gateway 报价只读内存或账号作用域内的磁盘快照，不发网络请求。必须等它完成，
    // 因为 hydrateFromDisk 还负责恢复同一快照声明的账本币种。
    deps.getGatewayModelPricing(),
    Promise.resolve(deps.getReferenceModelPricing()),
  ]);
  const heatmapCutoff = windowDays === 'all' ? null : shiftDayKey(todayKey, -(windowDays - 1));
  const modelCutoff = modelWindowDays === 'all'
    ? null
    : shiftDayKey(todayKey, -(modelWindowDays - 1));
  // 一次查询同时服务两个窗口: 热力图 tooltip 的每日 token (heatmap 窗口) 与
  // 模型拆分聚合 (30 天窗口)。取更早的 cutoff (ISO day key 字符串可直接比较)。
  const usageRowsSince = heatmapCutoff === null || modelCutoff === null
    ? '0000-01-01'
    : heatmapCutoff < modelCutoff
      ? heatmapCutoff
      : modelCutoff;
  const rawModels = await deps.getModelUsageSince(usageRowsSince);
  const priceOverrides = deps.getModelPriceOverridesSnapshot();
  const available = new Set<MoneyCurrency>();
  for (const row of spendDayRows) {
    if (heatmapCutoff && row.day < heatmapCutoff && modelCutoff && row.day < modelCutoff) continue;
    for (const money of row.monies) if (money.amount > 0) available.add(money.currency);
  }
  const pricedModels = rawModels.map((row) => {
    let money = row.money;
    if (
      row.agentKind !== 'acp' &&
      (!modelCutoff || row.day >= modelCutoff) &&
      isSubscriptionUsageModel(row.model) &&
      money.kind !== 'value-estimate' &&
      money.amount === 0
    ) {
      const quote = getSubscriptionValuePriceFor(
        usageAgentKind(row.agentKind),
        displayModelName(row.model),
        pricing,
        row.day,
        priceOverrides,
      );
      money = computePriceQuoteTurnMoney(row, quote) ?? money;
    }
    if (money.amount > 0 || (row.agentKind === 'acp' && money.kind === 'value-estimate')) {
      available.add(money.currency);
    }
    return { ...row, money };
  });
  const currencies = [...available].sort();
  const ledgerCurrency =
    opts?.currency ?? (currencies.length === 1 ? currencies[0] : currentLedgerCurrency());
  const zeroActual = (): RegionalMoney => ({
    amount: 0,
    currency: ledgerCurrency,
    approximate: false,
    kind: 'actual-cost',
  });
  const zeroEstimate = (): RegionalMoney => ({
    amount: 0,
    currency: ledgerCurrency,
    approximate: true,
    kind: 'value-estimate',
    estimateReasons: ['subscription-value'],
  });
  const toDisplayMoney = (money: RegionalMoney): RegionalMoney =>
    convertMoneyForDisplay(money, ledgerCurrency);
  const addOrZero = (
    values: RegionalMoney[],
    kind: 'actual-cost' | 'value-estimate' = 'actual-cost',
  ): RegionalMoney =>
    addCompatibleRegionalMoney(values.map(toDisplayMoney), ledgerCurrency) ??
    (kind === 'actual-cost' ? zeroActual() : zeroEstimate());

  const allDays = spendDayRows.map((row) => ({
    day: row.day,
    money: addOrZero(row.monies),
  }));
  const spendByDay = new Map(allDays.map((row) => [row.day, row.money.amount]));

  const allModelRows = pricedModels.map((row) => ({
    ...row,
    money: toDisplayMoney(row.money),
    acpHasEstimate: row.agentKind === 'acp' && row.money.kind === 'value-estimate',
    acpMissingPrice:
      row.agentKind === 'acp' &&
      (row.acpMissingPrice === true || row.money.kind !== 'value-estimate'),
  }));
  const modelRows = modelCutoff === null
    ? allModelRows
    : allModelRows.filter((r) => r.day >= modelCutoff);
  const taskUsage = opts?.includeTasks && deps.getTaskUsageSince
    ? await deps.getTaskUsageSince(modelCutoff ?? '0000-01-01')
    : null;

  const tokensByDay = new Map<string, number>();
  for (const row of allModelRows) {
    if (heatmapCutoff !== null && row.day < heatmapCutoff) continue;
    const rowTokens =
      row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheCreateTokens;
    tokensByDay.set(row.day, (tokensByDay.get(row.day) ?? 0) + rowTokens);
  }
  const daysMap = new Map<string, UsageHistoryDay>();
  for (const r of allDays) {
    if ((heatmapCutoff === null || r.day >= heatmapCutoff) && r.money.amount > 0) {
      daysMap.set(r.day, { day: r.day, money: r.money, tokens: 0 });
    }
  }
  for (const [day, tokens] of tokensByDay) {
    if (tokens <= 0) continue;
    const existing = daysMap.get(day);
    if (existing) existing.tokens = tokens;
    else daysMap.set(day, { day, money: zeroActual(), tokens });
  }
  const days = [...daysMap.values()].sort((a, b) => (a.day < b.day ? -1 : 1));

  const hasMissingPendingSubscriptionPrice = modelRows.some(
    (r) =>
      r.agentKind !== 'acp' &&
      isSubscriptionUsageModel(r.model) &&
      r.money.kind !== 'value-estimate' &&
      !getSubscriptionValuePriceFor(
        r.agentKind === 'codex' ? 'codex' : r.agentKind === 'pi' ? 'pi' : 'claude-code',
        displayModelName(r.model),
        pricing,
        r.day,
        priceOverrides,
      ),
  );
  const estimatesPending = hasMissingPendingSubscriptionPrice && deps.isModelPricingRefreshInFlight();

  const resolveModel = usageModelResolver(deps.getUsageCatalog?.() ?? BUNDLED_CATALOG);
  const byKey = new Map<string, UsageHistoryModel>();
  const subscriptionEstimatesByKey = new Map<string, RegionalMoney[]>();
  let todayTokens = 0;
  let last30DaysTokens = 0;
  for (const row of modelRows) {
    const rowTokens =
      row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheCreateTokens;
    last30DaysTokens += rowTokens;
    if (row.day === todayKey) todayTokens += rowTokens;
  }
  for (const row of modelRows) {
    const agentKind = usageAgentKind(row.agentKind);
    const identity = resolveModel(row.model);
    const key = JSON.stringify([usageEngineKey(agentKind, row.providerId), identity.model]);
    let agg = byKey.get(key);
    if (!agg) {
      agg = {
        agentKind,
        ...identity,
        ...(row.providerId && { providerId: row.providerId }),
        ...(row.engineName && { engineName: row.engineName }),
        money: zeroActual(),
        estimatedMoney: null,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
      };
      byKey.set(key, agg);
    }
    if (row.money.amount > 0 && row.money.kind === 'actual-cost') {
      agg.money =
        agg.money.amount > 0
          ? (addCompatibleRegionalMoney([agg.money, row.money], ledgerCurrency) ?? row.money)
          : row.money;
    }
    agg.inputTokens += row.inputTokens;
    agg.outputTokens += row.outputTokens;
    agg.cacheReadTokens += row.cacheReadTokens;
    agg.cacheCreateTokens += row.cacheCreateTokens;
    if (row.engineName) agg.engineName = row.engineName;
    if (row.acpMissingPrice) agg.acpMissingPrice = true;
    if (row.acpHasEstimate || (agentKind !== 'acp' && isSubscriptionUsageModel(row.model))) {
      const estimate = row.money.kind === 'value-estimate' ? row.money : null;
      if (estimate && (estimate.amount || row.acpHasEstimate)) {
        const estimates = subscriptionEstimatesByKey.get(key) ?? [];
        estimates.push(estimate);
        subscriptionEstimatesByKey.set(key, estimates);
      }
    }
  }
  for (const [key, m] of byKey) {
    const estimates = subscriptionEstimatesByKey.get(key);
    if (estimates?.length) m.estimatedMoney = addCompatibleRegionalMoney(estimates, ledgerCurrency);
  }
  const models = [...byKey.values()];

  const modelDailyBuckets = new Map<
    string,
    {
      day: string;
      agentKind: UsageHistoryModel['agentKind'];
      identity: ReturnType<typeof resolveModel>;
      source?: string;
      providerId?: string;
      engineName?: string;
      requestCount?: number;
      apiMonies: RegionalMoney[];
      estimateMonies: RegionalMoney[];
      acpHasEstimate: boolean;
      acpMissingPrice: boolean;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheCreateTokens: number;
    }
  >();
  for (const row of modelRows) {
    const agentKind = usageAgentKind(row.agentKind);
    const identity = resolveModel(row.model);
    const bucketKey = [row.day, agentKind, row.model, row.source ?? '', row.providerId ?? ''].join(
      '\u0000',
    );
    let bucket = modelDailyBuckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        day: row.day,
        agentKind,
        identity,
        source: row.source,
        providerId: row.providerId,
        engineName: row.engineName,
        requestCount: row.requestCount,
        apiMonies: [],
        estimateMonies: [],
        acpHasEstimate: false,
        acpMissingPrice: false,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreateTokens: 0,
      };
      modelDailyBuckets.set(bucketKey, bucket);
    } else {
      if (row.engineName && !bucket.engineName) bucket.engineName = row.engineName;
      if (row.requestCount !== undefined) {
        bucket.requestCount = (bucket.requestCount ?? 0) + row.requestCount;
      }
    }
    if (row.money.kind === 'actual-cost' && row.money.amount > 0) {
      bucket.apiMonies.push(row.money);
    }
    const isEstimateRow =
      (row.acpHasEstimate || (agentKind !== 'acp' && isSubscriptionUsageModel(row.model))) &&
      row.money.kind === 'value-estimate';
    if (isEstimateRow && (row.money.amount > 0 || row.acpHasEstimate)) {
      bucket.estimateMonies.push(row.money);
    }
    if (row.acpHasEstimate) bucket.acpHasEstimate = true;
    if (row.acpMissingPrice) bucket.acpMissingPrice = true;
    bucket.inputTokens += row.inputTokens;
    bucket.outputTokens += row.outputTokens;
    bucket.cacheReadTokens += row.cacheReadTokens;
    bucket.cacheCreateTokens += row.cacheCreateTokens;
  }
  const modelDaily: UsageHistoryModelDay[] = [...modelDailyBuckets.values()].map((bucket) => {
    const apiMoney =
      bucket.apiMonies.length > 0 ? addOrZero(bucket.apiMonies, 'actual-cost') : zeroActual();
    const nonZeroEstimates = bucket.estimateMonies.filter((value) => value.amount > 0);
    const subscriptionEstimateMoney =
      nonZeroEstimates.length > 0
        ? addOrZero(nonZeroEstimates, 'value-estimate')
        : bucket.estimateMonies.length > 0
          ? addOrZero(bucket.estimateMonies, 'value-estimate')
          : zeroEstimate();
    const money = apiMoney.amount > 0 ? apiMoney : subscriptionEstimateMoney;
    return {
      ...(bucket.agentKind === 'acp'
        ? { acpHasEstimate: bucket.acpHasEstimate, acpMissingPrice: bucket.acpMissingPrice }
        : {}),
      day: bucket.day,
      agentKind: bucket.agentKind,
      requestCount: bucket.requestCount,
      source: bucket.source,
      providerId: bucket.providerId,
      ...(bucket.engineName && { engineName: bucket.engineName }),
      ...bucket.identity,
      money,
      apiMoney,
      subscriptionEstimateMoney,
      tokens:
        bucket.inputTokens +
        bucket.outputTokens +
        bucket.cacheReadTokens +
        bucket.cacheCreateTokens,
      inputTokens: bucket.inputTokens,
      outputTokens: bucket.outputTokens,
      cacheReadTokens: bucket.cacheReadTokens,
      cacheCreateTokens: bucket.cacheCreateTokens,
    };
  });

  const comparable = (m: UsageHistoryModel) =>
    m.money.amount > 0 ? m.money.amount : (m.estimatedMoney?.amount ?? -1);
  models.sort((a, b) => {
    const diff = comparable(b) - comparable(a);
    if (diff !== 0) return diff;
    const tokens = (m: UsageHistoryModel) =>
      m.inputTokens + m.outputTokens + m.cacheReadTokens + m.cacheCreateTokens;
    return tokens(b) - tokens(a);
  });

  const heuristicThreshold = (base: number, currency: MoneyCurrency): number =>
    currency === 'CNY' ? base * USD_TO_CNY_FIXED_RATE : base;
  const activeDayMin = heuristicThreshold(ACTIVE_DAY_MIN_USD, ledgerCurrency);
  const anomalyMinToday = heuristicThreshold(ANOMALY_MIN_TODAY_USD, ledgerCurrency);
  const activeDays = allDays
    .filter(
      (row) => row.money.amount >= heuristicThreshold(ACTIVE_DAY_MIN_USD, row.money.currency),
    )
    .map((row) => row.day);
  const last30ActualByDay = new Map<string, RegionalMoney>();
  for (const row of allDays) {
    if (modelCutoff === null || row.day >= modelCutoff) {
      last30ActualByDay.set(row.day, row.money);
    }
  }
  const last30SubscriptionEstimateByDay = new Map<string, RegionalMoney[]>();
  for (const row of modelDaily) {
    if (row.subscriptionEstimateMoney.amount <= 0) continue;
    const values = last30SubscriptionEstimateByDay.get(row.day) ?? [];
    values.push(row.subscriptionEstimateMoney);
    last30SubscriptionEstimateByDay.set(row.day, values);
  }
  const last30 = addOrZero([...last30ActualByDay.values()]);
  const last30EstimatedValue = addOrZero(
    [...last30SubscriptionEstimateByDay.values()].flat(),
    'value-estimate',
  );
  const last30WithEstimatedValue =
    last30EstimatedValue.amount > 0
      ? (addCompatibleRegionalMoney([last30, last30EstimatedValue], ledgerCurrency) ?? last30)
      : last30;
  const exposedLast30EstimatedValue =
    last30EstimatedValue.currency === last30WithEstimatedValue.currency
      ? last30EstimatedValue
      : zeroEstimate();
  const anomalyRaw = computeAnomaly(spendByDay, todayKey, {
    activeDayMin,
    anomalyMinToday,
  });
  const trailing7ApproxRows = allDays.filter(
    (row) =>
      row.day >= shiftDayKey(todayKey, -7) && row.day < todayKey && row.money.approximate,
  );
  const trailing7Approximate = trailing7ApproxRows.length > 0;
  const trailing7Reasons: MoneyEstimateReason[] = trailing7Approximate
    ? [
        ...new Set<MoneyEstimateReason>(
          trailing7ApproxRows.flatMap(
            (row): MoneyEstimateReason[] => row.money.estimateReasons ?? ['legacy-usd'],
          ),
        ),
      ]
    : [];
  const today =
    allDays.find((row) => row.day === todayKey && row.money.currency === ledgerCurrency)?.money ??
    zeroActual();

  return {
    generatedAt: Date.now(),
    todayKey,
    currencies,
    estimatesPending,
    days,
    modelDaily,
    models,
    ...(taskUsage
      ? {
          taskDaily: taskUsage.rows,
          tasks: taskUsage.tasks.map((task) => ({
            ...task,
            modelLabel: task.model ? usageTaskModelLabel(resolveModel, task.model) : undefined,
          })),
        }
      : {}),
    streak: computeStreaks(activeDays, todayKey),
    totals: {
      today,
      last30Days: last30,
      last30DaysWithEstimatedValue: last30WithEstimatedValue,
      last30DaysEstimatedValue: exposedLast30EstimatedValue,
      todayTokens,
      last30DaysTokens,
    },
    anomaly: {
      isAnomalous: anomalyRaw.isAnomalous,
      trailing7DayAvg:
        anomalyRaw.trailing7DayAvg === null
          ? null
          : {
              amount: anomalyRaw.trailing7DayAvg,
              currency: ledgerCurrency,
              approximate: trailing7Approximate,
              kind: 'actual-cost',
              ...(trailing7Reasons.length > 0 ? { estimateReasons: trailing7Reasons } : {}),
            },
    },
  };
}

/**
 * 其它电脑的行按它自己的本地日历记账,只精确到天,无法按小时换算到本机日历。
 * 合并口径:各设备按本地日期计;对方已跨入本机的「明天」时,超出本机今天的行归到本机
 * 今天 —— 否则那部分用量既不进今日合计,也不会出现在以本机今天为锚的图表里。
 */
export function clampPeerRowsToToday(rows: UsageDeviceRows, todayKey: string): UsageDeviceRows {
  const clamp = (day: string): string => (day > todayKey ? todayKey : day);
  return {
    spendDays: rows.spendDays.map((row) => ({ ...row, day: clamp(row.day) })),
    modelRows: rows.modelRows.map((row) => ({ ...row, day: clamp(row.day) })),
    sessionRows: rows.sessionRows.map((row) => ({ ...row, day: clamp(row.day) })),
    tasks: rows.tasks,
  };
}

/** 按设备范围替换原始行读取; 价格、账本币种等其余依赖不变。 */
export function usageHistoryDepsForScope(
  base: UsageHistoryDeps,
  scope: UsageHistoryDeviceScope,
  snapshot: Pick<PeerUsageSnapshot, 'peerRows'>,
): UsageHistoryDeps {
  if (scope === 'local') return base;
  let combined: Promise<UsageDeviceRows> | null = null;
  const rows = (): Promise<UsageDeviceRows> => {
    combined ??= (async () => {
      const todayKey = base.todayKey();
      const peer = (rows: UsageDeviceRows): UsageDeviceRows => clampPeerRowsToToday(rows, todayKey);
      if (scope !== 'all') {
        const one = snapshot.peerRows.get(scope);
        return one
          ? combineUsageDeviceRows([peer(one)])
          : { spendDays: [], modelRows: [], sessionRows: [], tasks: [] };
      }
      const [spendDays, modelRows] = await Promise.all([
        base.getAllSpendDays(),
        base.getModelUsageSince('0000-01-01'),
      ]);
      return combineUsageDeviceRows([
        { spendDays, modelRows, sessionRows: [], tasks: [] },
        ...[...snapshot.peerRows.values()].map(peer),
      ]);
    })();
    return combined;
  };
  return {
    ...base,
    getAllSpendDays: async () => (await rows()).spendDays,
    getModelUsageSince: async (sinceDayKey) =>
      (await rows()).modelRows.filter((row) => row.day >= sinceDayKey),
    getTaskUsageSince: async (sinceDayKey) => {
      const todayKey = base.todayKey();
      const parts: Array<{ rows: UsageHistoryTaskDay[]; tasks: UsageHistoryTask[] }> = [];
      if (scope === 'all' && base.getTaskUsageSince) {
        parts.push(await base.getTaskUsageSince(sinceDayKey));
      }
      for (const [deviceId, peerRows] of snapshot.peerRows) {
        if (scope !== 'all' && scope !== deviceId) continue;
        const clamped = clampPeerRowsToToday(peerRows, todayKey);
        parts.push(
          tagTaskUsage(deviceId, {
            rows: clamped.sessionRows.filter((row) => row.day >= sinceDayKey),
            tasks: clamped.tasks,
          }),
        );
      }
      return {
        rows: parts.flatMap((part) => part.rows),
        tasks: parts.flatMap((part) => part.tasks),
      };
    },
  };
}

/** 本机设备条目兜底: 设备目录尚未读到 (未登录 / 未连接) 时选择器仍有「本机」。 */
export function devicesWithSelf(snapshot: PeerUsageSnapshot): UsageDeviceSummary[] {
  if (snapshot.devices.some((device) => device.isSelf)) return snapshot.devices;
  return [
    {
      deviceId: snapshot.selfDeviceId ?? 'local',
      name: '',
      platform: null,
      isSelf: true,
      syncedAt: null,
      status: 'ok',
    },
    ...snapshot.devices,
  ];
}

/** DB 出错时的兜底空 payload (查询型 handler fallback-data 模式)。 */
export function emptyUsageHistoryPayload(): UsageHistoryPayload {
  const todayKey = localDayKey();
  return {
    generatedAt: Date.now(),
    todayKey,
    stale: false,
    estimatesPending: false,
    days: [],
    modelDaily: [],
    models: [],
    streak: { current: 0, longest: 0 },
    totals: {
      today: zeroUsageMoney(),
      last30Days: zeroUsageMoney(),
      last30DaysWithEstimatedValue: zeroUsageMoney(),
      last30DaysEstimatedValue: zeroUsageMoney('value-estimate'),
      todayTokens: 0,
      last30DaysTokens: 0,
    },
    anomaly: { isAnomalous: false, trailing7DayAvg: null },
  };
}

// v5:日账改为按币种分行后折叠口径变了；v4 快照是用「按区域猜出来的账本币种」折叠出来
//    的聚合值，直接沿用会让升级后的首页继续显示按错币种算出的历史。整份作废重算。
// v4:恢复 CN usage 的 CNY 账本口径，并让订阅 USD 估值按 6.7 投影到 CNY。
// v6：重算每日展示投影，避免迁移前的 USD 历史继续沿用已归零的旧缓存
// v10：重算曾将独立目录模型按推理档位、日期或版本后缀合并的展示聚合。
// v11：聚合展示把异币种金额按固定汇率换算到当前展示币种，并合并同模型跨币种拆分行，作废旧截断缓存。
const DISK_CACHE_VERSION = 11;
/** 后台刷新完成后, renderer 的短轮询能拿到 fresh payload, 避免 stale 状态自循环。 */
const MEMORY_FRESH_MS = 10_000;

interface DiskCachePayload {
  version?: number;
  optsKey?: string;
  payload?: unknown;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function validateUsageHistoryPayload(value: unknown): UsageHistoryPayload | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const payload = value as Partial<UsageHistoryPayload>;
  if (!isFiniteNumber(payload.generatedAt) || !isNonEmptyString(payload.todayKey)) return null;
  if (!Array.isArray(payload.days) || !Array.isArray(payload.modelDaily) || !Array.isArray(payload.models)) return null;
  if (!payload.streak || !payload.totals || !payload.anomaly) return null;
  if (!isFiniteNumber(payload.streak.current) || !isFiniteNumber(payload.streak.longest)) return null;
  if (
    !normalizeRegionalMoney(payload.totals.today) ||
    !normalizeRegionalMoney(payload.totals.last30Days) ||
    !normalizeRegionalMoney(payload.totals.last30DaysWithEstimatedValue) ||
    !normalizeRegionalMoney(payload.totals.last30DaysEstimatedValue) ||
    !isFiniteNumber(payload.totals.todayTokens) ||
    !isFiniteNumber(payload.totals.last30DaysTokens)
  ) {
    return null;
  }
  if (
    typeof payload.anomaly.isAnomalous !== 'boolean' ||
    !(
      normalizeRegionalMoney(payload.anomaly.trailing7DayAvg) ||
      payload.anomaly.trailing7DayAvg === null
    )
  ) {
    return null;
  }
  return {
    generatedAt: payload.generatedAt,
    todayKey: payload.todayKey,
    stale: Boolean(payload.stale),
    estimatesPending: Boolean(payload.estimatesPending),
    currencies: payload.currencies,
    days: payload.days as UsageHistoryDay[],
    modelDaily: payload.modelDaily as UsageHistoryModelDay[],
    models: payload.models as UsageHistoryModel[],
    streak: payload.streak,
    totals: payload.totals,
    anomaly: payload.anomaly,
    ...(Array.isArray(payload.devices) ? { devices: payload.devices } : {}),
    ...(Array.isArray(payload.taskDaily) && Array.isArray(payload.tasks)
      ? { taskDaily: payload.taskDaily, tasks: payload.tasks }
      : {}),
  };
}

function freshPayload(payload: UsageHistoryPayload): UsageHistoryPayload {
  return { ...payload, stale: false };
}

function stalePayload(payload: UsageHistoryPayload): UsageHistoryPayload {
  return { ...payload, stale: true };
}

function isMemoryFresh(payload: UsageHistoryPayload): boolean {
  return Date.now() - payload.generatedAt < MEMORY_FRESH_MS;
}

export interface CachedUsageHistoryReaderConfig {
  historyDeps: UsageHistoryDeps;
  getUserId: () => string | null;
  getUsageTaskMeta: typeof getUsageTaskMeta;
  getPeerUsageSync: () => PeerUsageSync | null;
  getSelfDeviceId?: () => string | null;
  diskCachePath?: () => string | null;
  canWriteDiskCache?: () => boolean;
  isOwnerCurrent?: () => boolean;
  log?: Pick<Logger, 'debug' | 'warn'>;
}

export interface CachedUsageHistoryReader {
  readUsageHistory(opts?: UsageHistoryReadOptions): Promise<UsageHistoryPayload>;
  resetCache(): void;
}

/**
 * Shared zero-Electron cached + singleflight + cross-device usage history reader
 * used by both Desktop (`usageHistory.ts`) and Node Host (`apps/host/src/agent/usage-service.ts`).
 */
export function createCachedUsageHistoryReader(
  config: CachedUsageHistoryReaderConfig,
): CachedUsageHistoryReader {
  let cachedHistory: UsageHistoryPayload | null = null;
  let cachedHistoryOptsKey: string | null = null;
  let hydrateInFlight: Promise<UsageHistoryPayload | null> | null = null;
  let hydratedOptsKeys = new Set<string>();
  let refreshInFlightByOptsKey = new Map<string, Promise<UsageHistoryPayload | null>>();
  let refreshGenerationByOptsKey = new Map<string, number>();

  const ownerCurrent = () => (config.isOwnerCurrent ? config.isOwnerCurrent() : true);
  const todayKey = () => config.historyDeps.todayKey();

  function optsKey(opts?: UsageHistoryReadOptions): string {
    const device = normalizeDeviceScope(opts?.device);
    const days = normalizeWindowDays(opts?.days, 140);
    const modelDays = normalizeWindowDays(opts?.modelDays, MODEL_WINDOW_DAYS);
    const userId = config.getUserId() ?? 'anonymous';
    // Keep the pre-window-split key for the default request so existing disk
    // snapshots remain readable. Non-default model windows get their own key.
    const modelSuffix = modelDays === MODEL_WINDOW_DAYS ? '' : `|modelDays=${modelDays}`;
    // 'local' 沿用旧 key, 升级后首页与已有磁盘快照照常命中。
    const deviceSuffix = device === 'local' ? '' : `|device=${encodeURIComponent(device)}`;
    const taskSuffix = opts?.includeTasks ? '|tasks=1' : '';
    return `user=${encodeURIComponent(userId)}|days=${days}${modelSuffix}${deviceSuffix}${taskSuffix}${opts?.currency ? '|currency=' + opts.currency : ''}`;
  }

  async function hydrateFromDisk(expectedOptsKey: string): Promise<UsageHistoryPayload | null> {
    const file = config.diskCachePath?.() ?? null;
    if (!file) return null;
    if (hydratedOptsKeys.has(expectedOptsKey)) {
      return cachedHistoryOptsKey === expectedOptsKey ? cachedHistory : null;
    }
    if (!hydrateInFlight) {
      hydrateInFlight = (async () => {
        try {
          const raw = await fs.readFile(file, 'utf8');
          const parsed = JSON.parse(raw) as DiskCachePayload;
          if (parsed.version !== DISK_CACHE_VERSION || parsed.optsKey !== expectedOptsKey) return null;
          const payload = validateUsageHistoryPayload(parsed.payload);
          if (!payload || !ownerCurrent()) return null;
          cachedHistory = freshPayload(payload);
          cachedHistoryOptsKey = expectedOptsKey;
          return cachedHistory;
        } catch (err) {
          const code = typeof err === 'object' && err && 'code' in err ? String((err as { code?: unknown }).code) : '';
          if (code !== 'ENOENT') {
            config.log?.debug('hydrate usage history cache failed:', err instanceof Error ? err.message : String(err));
          }
          return null;
        } finally {
          hydratedOptsKeys.add(expectedOptsKey);
          hydrateInFlight = null;
        }
      })();
    }
    const payload = await hydrateInFlight;
    return cachedHistoryOptsKey === expectedOptsKey ? payload : null;
  }

  async function writeDiskCache(expectedOptsKey: string, payload: UsageHistoryPayload): Promise<void> {
    if (config.canWriteDiskCache && !config.canWriteDiskCache()) return;
    if (!ownerCurrent()) return;
    const file = config.diskCachePath?.() ?? null;
    if (!file) return;
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      if ((config.canWriteDiskCache && !config.canWriteDiskCache()) || !ownerCurrent()) return;
      const diskPayload: DiskCachePayload = {
        version: DISK_CACHE_VERSION,
        optsKey: expectedOptsKey,
        payload: freshPayload(payload),
      };
      await fs.writeFile(file, JSON.stringify(diskPayload), 'utf8');
    } catch (err) {
      config.log?.debug('write usage history cache failed:', err instanceof Error ? err.message : String(err));
    }
  }

  function rememberFreshUsageHistory(expectedOptsKey: string, payload: UsageHistoryPayload): void {
    if (!ownerCurrent()) return;
    cachedHistory = payload;
    cachedHistoryOptsKey = expectedOptsKey;
    if (!payload.estimatesPending) void writeDiskCache(expectedOptsKey, payload);
  }

  function nextRefreshGeneration(expectedOptsKey: string): number {
    const next = (refreshGenerationByOptsKey.get(expectedOptsKey) ?? 0) + 1;
    refreshGenerationByOptsKey.set(expectedOptsKey, next);
    return next;
  }

  function isLatestRefreshGeneration(expectedOptsKey: string, generation: number): boolean {
    return refreshGenerationByOptsKey.get(expectedOptsKey) === generation;
  }

  async function readScopedUsageHistory(opts?: UsageHistoryReadOptions): Promise<UsageHistoryPayload> {
    const scope = normalizeDeviceScope(opts?.device);
    const peerSync = scope === 'local' ? null : config.getPeerUsageSync();
    if (!peerSync) {
      const selfDeviceId = config.getSelfDeviceId?.() ?? null;
      const emptySnapshot: PeerUsageSnapshot = {
        version: 0,
        selfDeviceId,
        devices: [],
        peerRows: new Map(),
      };
      // When a specific remote device is requested without peer sync, scope through
      // `usageHistoryDepsForScope` so local rows are never misreported as that peer's usage.
      const useLocal = scope === 'local' || scope === 'all' || (selfDeviceId !== null && scope === selfDeviceId);
      const deps = useLocal
        ? config.historyDeps
        : usageHistoryDepsForScope(config.historyDeps, scope, emptySnapshot);
      const payload = await readUsageHistoryWith(deps, opts);
      return scope === 'local'
        ? payload
        : {
            ...payload,
            devices: devicesWithSelf(emptySnapshot),
          };
    }
    const snapshot = await peerSync.snapshot();
    const effectiveDeps =
      snapshot.selfDeviceId !== null && scope === snapshot.selfDeviceId
        ? config.historyDeps
        : usageHistoryDepsForScope(config.historyDeps, scope, snapshot);
    const payload = await readUsageHistoryWith(effectiveDeps, opts);
    return {
      ...payload,
      devices: devicesWithSelf(snapshot),
      devicesSyncing: peerSync.isSyncing(),
      peerVersion: snapshot.version,
    };
  }

  async function refreshUsageHistory(
    expectedOptsKey: string,
    opts?: UsageHistoryReadOptions,
  ): Promise<UsageHistoryPayload | null> {
    if (opts?.forceRefresh) {
      refreshInFlightByOptsKey.delete(expectedOptsKey);
      const generation = nextRefreshGeneration(expectedOptsKey);
      return readScopedUsageHistory(opts)
        .then((payload) => {
          const next = freshPayload(payload);
          if (isLatestRefreshGeneration(expectedOptsKey, generation)) {
            rememberFreshUsageHistory(expectedOptsKey, next);
          }
          return next;
        })
        .catch((err) => {
          config.log?.debug('refresh usage history failed:', err instanceof Error ? err.message : String(err));
          return null;
        });
    }
    const current = refreshInFlightByOptsKey.get(expectedOptsKey);
    if (current) return current;
    const generation = nextRefreshGeneration(expectedOptsKey);
    const nextRefresh = readScopedUsageHistory(opts)
      .then((payload) => {
        const next = freshPayload(payload);
        if (isLatestRefreshGeneration(expectedOptsKey, generation)) {
          rememberFreshUsageHistory(expectedOptsKey, next);
        }
        return next;
      })
      .catch((err) => {
        config.log?.debug('refresh usage history failed:', err instanceof Error ? err.message : String(err));
        return null;
      })
      .finally(() => {
        refreshInFlightByOptsKey.delete(expectedOptsKey);
      });
    refreshInFlightByOptsKey.set(expectedOptsKey, nextRefresh);
    return nextRefresh;
  }

  function refreshUsageHistoryInBackground(expectedOptsKey: string, opts?: UsageHistoryReadOptions): void {
    void refreshUsageHistory(expectedOptsKey, opts);
  }

  function unreadUsageHistoryPayload(): UsageHistoryPayload {
    return stalePayload(emptyUsageHistoryPayload());
  }

  async function withCurrentLocalTasks(payload: UsageHistoryPayload): Promise<UsageHistoryPayload> {
    if (!payload.tasks?.some((task) => task.deviceId === LOCAL_TASK_DEVICE)) return payload;
    let current: Map<string, Awaited<ReturnType<typeof getUsageTaskMeta>>[number]>;
    try {
      current = new Map((await config.getUsageTaskMeta()).map((task) => [task.sessionId, task]));
    } catch (err) {
      config.log?.debug('read usage task meta failed:', err instanceof Error ? err.message : String(err));
      return payload;
    }
    const resolveModel = usageModelResolver();
    return {
      ...payload,
      tasks: payload.tasks.flatMap((task) => {
        if (task.deviceId !== LOCAL_TASK_DEVICE) return [task];
        const meta = current.get(task.sessionId);
        return meta
          ? [{ ...task, ...meta, modelLabel: meta.model ? usageTaskModelLabel(resolveModel, meta.model) : undefined }]
          : [];
      }),
    };
  }

  async function readAggregatedUsageHistory(
    opts?: UsageHistoryReadOptions,
  ): Promise<UsageHistoryPayload> {
    const key = optsKey(opts);
    const peerSync = normalizeDeviceScope(opts?.device) === 'local' ? null : config.getPeerUsageSync();
    if (peerSync) void peerSync.sync();
    const peerFresh = (payload: UsageHistoryPayload): boolean =>
      !peerSync || (!peerSync.isSyncing() && payload.peerVersion === peerSync.version());
    const settle = (payload: UsageHistoryPayload): UsageHistoryPayload => {
      if (peerFresh(payload)) {
        return freshPayload({ ...payload, ...(peerSync ? { devicesSyncing: false } : {}) });
      }
      if (peerSync && payload.peerVersion !== peerSync.version()) {
        refreshUsageHistoryInBackground(key, opts);
      }
      return stalePayload({ ...payload, devicesSyncing: peerSync?.isSyncing() ?? false });
    };
    if (opts?.forceRefresh) {
      const fresh = await refreshUsageHistory(key, opts);
      if (fresh) return settle(fresh);
      if (cachedHistory && cachedHistoryOptsKey === key) return stalePayload(cachedHistory);
      const diskPayload = await hydrateFromDisk(key);
      if (diskPayload) return stalePayload(diskPayload);
      return unreadUsageHistoryPayload();
    }
    if (cachedHistory && cachedHistoryOptsKey === key) {
      if (refreshInFlightByOptsKey.has(key)) return stalePayload(cachedHistory);
      const reusable =
        isMemoryFresh(cachedHistory) ||
        (peerSync !== null &&
          cachedHistory.peerVersion === peerSync.version() &&
          cachedHistory.todayKey === todayKey());
      if (reusable) return settle(cachedHistory);
      refreshUsageHistoryInBackground(key, opts);
      return stalePayload(cachedHistory);
    }
    const diskPayload = await hydrateFromDisk(key);
    if (diskPayload) {
      refreshUsageHistoryInBackground(key, opts);
      return stalePayload(diskPayload);
    }
    const fresh = await refreshUsageHistory(key, opts);
    return fresh ? settle(fresh) : unreadUsageHistoryPayload();
  }

  return {
    async readUsageHistory(opts?: UsageHistoryReadOptions): Promise<UsageHistoryPayload> {
      const payload = await withCurrentLocalTasks(await readAggregatedUsageHistory(opts));
      const peerSync = normalizeDeviceScope(opts?.device) === 'local' ? null : config.getPeerUsageSync();
      if (!peerSync) return payload;
      return {
        ...payload,
        devices: devicesWithSelf(await peerSync.snapshot()),
        devicesSyncing: peerSync.isSyncing(),
      };
    },
    resetCache(): void {
      cachedHistory = null;
      cachedHistoryOptsKey = null;
      hydrateInFlight = null;
      hydratedOptsKeys = new Set<string>();
      refreshInFlightByOptsKey = new Map<string, Promise<UsageHistoryPayload | null>>();
      refreshGenerationByOptsKey = new Map<string, number>();
    },
  };
}
