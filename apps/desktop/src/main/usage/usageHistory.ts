/**
 * usageHistory — 首页用量仪表盘的聚合查询 (Desktop Electron shell + 磁盘缓存)。
 *
 * 纯聚合引擎与类型已抽至零 Electron 的 `./usageHistoryCore.ts`，供桌面与 Node Host 共用。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { getAllSpendDays, localDayKey } from '../localDb/dailySpend';
import { getModelUsageSince } from '../localDb/dailyModelUsage';
import { getSessionUsageSince, getUsageTaskMeta } from '../localDb/dailySessionUsage';
import { getCurrentDbClientUserId } from '../localDb/client/current';
import { createLogger } from '../logger';
import { rebroadcastTodaySpend } from '../usageBroadcaster.js';
import { normalizeRegionalMoney } from '../../shared/regionalMoney.js';
import { setAuxiliaryUsageChangedListener } from './auxiliaryUsage.js';
import {
  getGatewayModelPricing,
  isModelPricingRefreshInFlight,
} from './modelPricing';
import {
  getReferenceModelPricing,
  readModelPriceOverridesSnapshot,
} from './referenceModelPricing';
import { getPeerUsageSync } from './peerUsageSync';
import { usageModelResolver } from './usageModelCatalog.js';
import {
  LOCAL_TASK_DEVICE,
  MODEL_WINDOW_DAYS,
  devicesWithSelf,
  emptyUsageHistoryPayload,
  localTaskUsage,
  normalizeDeviceScope,
  normalizeWindowDays,
  readUsageHistoryWith,
  usageHistoryDepsForScope,
  usageTaskModelLabel,
  type UsageHistoryDay,
  type UsageHistoryDeps,
  type UsageHistoryModel,
  type UsageHistoryModelDay,
  type UsageHistoryPayload,
  type UsageHistoryReadOptions,
} from './usageHistoryCore.js';

export {
  LOCAL_TASK_DEVICE,
  MODEL_WINDOW_DAYS,
  clampPeerRowsToToday,
  claudeSubscriptionUsageModelKey,
  codexApiUsageModelKey,
  codexSubscriptionUsageModelKey,
  combineUsageDeviceRows,
  computeAnomaly,
  computeStreaks,
  emptyUsageHistoryPayload,
  getSubscriptionValuePriceFor,
  piSubscriptionUsageModelKey,
  prevDayKey,
  readUsageHistoryWith,
  shiftDayKey,
  usageHistoryDepsForScope,
  usageTaskKey,
  type UsageHistoryDay,
  type UsageHistoryDeps,
  type UsageHistoryDeviceScope,
  type UsageHistoryModel,
  type UsageHistoryModelDay,
  type UsageHistoryPayload,
  type UsageHistoryReadOptions,
  type UsageHistoryTask,
  type UsageHistoryTaskDay,
} from './usageHistoryCore.js';

const log = createLogger('usageHistory');
setAuxiliaryUsageChangedListener(() => { void rebroadcastTodaySpend(); });

// v5:日账改为按币种分行后折叠口径变了；v4 快照是用「按区域猜出来的账本币种」折叠出来
//    的聚合值，直接沿用会让升级后的首页继续显示按错币种算出的历史。整份作废重算。
// v4:恢复 CN usage 的 CNY 账本口径，并让订阅 USD 估值按 6.7 投影到 CNY。
// v6：重算每日展示投影，避免迁移前的 USD 历史继续沿用已归零的旧缓存
// v10：重算曾将独立目录模型按推理档位、日期或版本后缀合并的展示聚合。
// v11：聚合展示把异币种金额按固定汇率换算到当前展示币种，并合并同模型跨币种拆分行，作废旧截断缓存。
const DISK_CACHE_VERSION = 11;
const DISK_CACHE_FILE = 'usage-history.json';
/** 后台刷新完成后, renderer 的短轮询能拿到 fresh payload, 避免 stale 状态自循环。 */
const MEMORY_FRESH_MS = 10_000;

const defaultDeps: UsageHistoryDeps = {
  getUsageCatalog: getActiveCatalog,
  getAllSpendDays,
  getModelUsageSince,
  getTaskUsageSince: async (sinceDayKey) => localTaskUsage(await getSessionUsageSince(sinceDayKey)),
  getGatewayModelPricing,
  getReferenceModelPricing,
  getModelPriceOverridesSnapshot: readModelPriceOverridesSnapshot,
  isModelPricingRefreshInFlight,
  todayKey: () => localDayKey(),
};

interface DiskCachePayload {
  version?: number;
  optsKey?: string;
  payload?: unknown;
}

let cachedHistory: UsageHistoryPayload | null = null;
let cachedHistoryOptsKey: string | null = null;
let hydrateInFlight: Promise<UsageHistoryPayload | null> | null = null;
let hydratedOptsKeys = new Set<string>();
let refreshInFlightByOptsKey = new Map<string, Promise<UsageHistoryPayload | null>>();
let refreshGenerationByOptsKey = new Map<string, number>();

function diskCachePath(): string {
  return path.join(app.getPath('userData'), 'cache', DISK_CACHE_FILE);
}

function optsKey(opts?: UsageHistoryReadOptions): string {
  const device = normalizeDeviceScope(opts?.device);
  const days = normalizeWindowDays(opts?.days, 140);
  const modelDays = normalizeWindowDays(opts?.modelDays, MODEL_WINDOW_DAYS);
  const userId = getCurrentDbClientUserId() ?? 'anonymous';
  // Keep the pre-window-split key for the default request so existing disk
  // snapshots remain readable. Non-default model windows get their own key.
  const modelSuffix = modelDays === MODEL_WINDOW_DAYS ? '' : `|modelDays=${modelDays}`;
  // 'local' 沿用旧 key, 升级后首页与已有磁盘快照照常命中。
  const deviceSuffix = device === 'local' ? '' : `|device=${encodeURIComponent(device)}`;
  const taskSuffix = opts?.includeTasks ? '|tasks=1' : '';
  return `user=${encodeURIComponent(userId)}|days=${days}${modelSuffix}${deviceSuffix}${taskSuffix}${opts?.currency ? '|currency=' + opts.currency : ''}`;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function validateUsageHistoryPayload(value: unknown): UsageHistoryPayload | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const payload = value as Partial<UsageHistoryPayload>;
  if (!isFiniteNumber(payload.generatedAt) || !isString(payload.todayKey)) return null;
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

async function hydrateFromDisk(expectedOptsKey: string): Promise<UsageHistoryPayload | null> {
  if (hydratedOptsKeys.has(expectedOptsKey)) {
    return cachedHistoryOptsKey === expectedOptsKey ? cachedHistory : null;
  }
  if (!hydrateInFlight) {
    hydrateInFlight = (async () => {
      try {
        const raw = await fs.readFile(diskCachePath(), 'utf8');
        const parsed = JSON.parse(raw) as DiskCachePayload;
        if (parsed.version !== DISK_CACHE_VERSION || parsed.optsKey !== expectedOptsKey) return null;
        const payload = validateUsageHistoryPayload(parsed.payload);
        if (!payload) return null;
        cachedHistory = freshPayload(payload);
        cachedHistoryOptsKey = expectedOptsKey;
        return cachedHistory;
      } catch (err) {
        const code = typeof err === 'object' && err && 'code' in err ? String((err as { code?: unknown }).code) : '';
        if (code !== 'ENOENT') {
          log.debug('hydrate usage history cache failed:', err instanceof Error ? err.message : String(err));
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
  const file = diskCachePath();
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const diskPayload: DiskCachePayload = {
      version: DISK_CACHE_VERSION,
      optsKey: expectedOptsKey,
      payload: freshPayload(payload),
    };
    await fs.writeFile(file, JSON.stringify(diskPayload), 'utf8');
  } catch (err) {
    log.debug('write usage history cache failed:', err instanceof Error ? err.message : String(err));
  }
}

function rememberFreshUsageHistory(expectedOptsKey: string, payload: UsageHistoryPayload): void {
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
        log.debug('refresh usage history failed:', err instanceof Error ? err.message : String(err));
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
      log.debug('refresh usage history failed:', err instanceof Error ? err.message : String(err));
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

async function readScopedUsageHistory(opts?: UsageHistoryReadOptions): Promise<UsageHistoryPayload> {
  const scope = normalizeDeviceScope(opts?.device);
  const peerSync = scope === 'local' ? null : getPeerUsageSync();
  if (!peerSync) {
    const payload = await readUsageHistoryWith(defaultDeps, opts);
    return scope === 'local'
      ? payload
      : {
          ...payload,
          devices: devicesWithSelf({ version: 0, selfDeviceId: null, devices: [], peerRows: new Map() }),
        };
  }
  const snapshot = await peerSync.snapshot();
  const payload = await readUsageHistoryWith(usageHistoryDepsForScope(defaultDeps, scope, snapshot), opts);
  return {
    ...payload,
    devices: devicesWithSelf(snapshot),
    devicesSyncing: peerSync.isSyncing(),
    peerVersion: snapshot.version,
  };
}

/**
 * 生产入口 (usage.ts adapter 注入给 IPC handler)。
 * 设备目录 / 状态 / 同步时间是展示元数据:在唯一出口按当前快照附上,不参与聚合与缓存
 * 失效判断 —— 聚合只随用量行变化(见 peerUsageSync 的聚合版本)。
 */
export async function readUsageHistory(opts?: UsageHistoryReadOptions): Promise<UsageHistoryPayload> {
  const payload = await withCurrentLocalTasks(await readAggregatedUsageHistory(opts));
  const peerSync = normalizeDeviceScope(opts?.device) === 'local' ? null : getPeerUsageSync();
  if (!peerSync) return payload;
  return {
    ...payload,
    devices: devicesWithSelf(await peerSync.snapshot()),
    devicesSyncing: peerSync.isSyncing(),
  };
}

async function withCurrentLocalTasks(payload: UsageHistoryPayload): Promise<UsageHistoryPayload> {
  if (!payload.tasks?.some((task) => task.deviceId === LOCAL_TASK_DEVICE)) return payload;
  let current: Map<string, Awaited<ReturnType<typeof getUsageTaskMeta>>[number]>;
  try {
    current = new Map((await getUsageTaskMeta()).map((task) => [task.sessionId, task]));
  } catch (err) {
    log.debug('read usage task meta failed:', err instanceof Error ? err.message : String(err));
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
  const peerSync = normalizeDeviceScope(opts?.device) === 'local' ? null : getPeerUsageSync();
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
        cachedHistory.todayKey === localDayKey());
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

function unreadUsageHistoryPayload(): UsageHistoryPayload {
  return stalePayload(emptyUsageHistoryPayload());
}

export function __resetUsageHistoryCacheForTesting(): void {
  cachedHistory = null;
  cachedHistoryOptsKey = null;
  hydrateInFlight = null;
  hydratedOptsKeys = new Set<string>();
  refreshInFlightByOptsKey = new Map<string, Promise<UsageHistoryPayload | null>>();
  refreshGenerationByOptsKey = new Map<string, number>();
}
