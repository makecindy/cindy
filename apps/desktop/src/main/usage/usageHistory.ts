import path from 'node:path';
import { app } from 'electron';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { getAllSpendDays, localDayKey } from '../localDb/dailySpend';
import { getModelUsageSince } from '../localDb/dailyModelUsage';
import { getSessionUsageSince, getUsageTaskMeta } from '../localDb/dailySessionUsage';
import { getCurrentDbClientUserId } from '../localDb/client/current';
import { createLogger } from '../logger';
import { rebroadcastTodaySpend } from '../usageBroadcaster.js';
import { setAuxiliaryUsageChangedListener } from './auxiliaryUsage.js';
import {
  getGatewayModelPricing,
  isModelPricingRefreshInFlight,
} from './modelPricing';
import {
  getReferenceModelPricing,
  readModelPriceOverridesSnapshot,
} from './referenceModelPricing';
import { currentProviderYears } from './providerPartyUsageStore.js';
import { getPeerUsageSync } from './peerUsageSync';
import {
  createCachedUsageHistoryReader,
  localTaskUsage,
  type UsageHistoryDeps,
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
  createCachedUsageHistoryReader,
  emptyUsageHistoryPayload,
  getSubscriptionValuePriceFor,
  piSubscriptionUsageModelKey,
  prevDayKey,
  readUsageHistoryWith,
  shiftDayKey,
  usageHistoryDepsForScope,
  usageTaskKey,
  type CachedUsageHistoryReader,
  type CachedUsageHistoryReaderConfig,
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

const DISK_CACHE_FILE = 'usage-history.json';

const defaultDeps: UsageHistoryDeps = {
  getUsageCatalog: getActiveCatalog,
  getProviderYears: currentProviderYears,
  getAllSpendDays,
  getModelUsageSince,
  getTaskUsageSince: async (sinceDayKey) => localTaskUsage(await getSessionUsageSince(sinceDayKey)),
  getGatewayModelPricing,
  getReferenceModelPricing,
  getModelPriceOverridesSnapshot: readModelPriceOverridesSnapshot,
  isModelPricingRefreshInFlight,
  todayKey: () => localDayKey(),
};

const desktopReader = createCachedUsageHistoryReader({
  historyDeps: defaultDeps,
  getUserId: () => getCurrentDbClientUserId(),
  getUsageTaskMeta,
  getPeerUsageSync,
  diskCachePath: () => path.join(app.getPath('userData'), 'cache', DISK_CACHE_FILE),
  log,
});

export function readUsageHistory(opts?: UsageHistoryReadOptions): Promise<UsageHistoryPayload> {
  return desktopReader.readUsageHistory(opts);
}

export function __resetUsageHistoryCacheForTesting(): void {
  desktopReader.resetCache();
}
