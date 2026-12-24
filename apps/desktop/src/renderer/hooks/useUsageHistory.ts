import type { YearlyProviderCounts } from '@cindy/maker-shared/recap-connections';
import { useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';

import { useEffect, useState } from 'react';
import {
  addCompatibleRegionalMoney,
  legacyUsdMoney,
  normalizeRegionalMoney,
  usdMoney,
  zeroUsageMoney,
  type MoneyCurrency,
  type RegionalMoney,
} from '../../shared/regionalMoney';
import { isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import { onPatch as onSessionPatch } from '@/lib/sessionsBus';
import type { UsagePluginEngine } from '../../shared/usagePluginEngine';
import { startVisibleInterval } from './useWindowVisible';

export interface UsageHistoryModel extends UsagePluginEngine {
  modelLabel?: string;
  acpMissingPrice?: boolean;
  agentKind: 'claude-code' | 'codex' | 'pi' | 'acp' | 'media' | 'auxiliary';
  model: string;
  money: RegionalMoney;
  estimatedMoney: RegionalMoney | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}

export interface UsageHistoryModelDay extends UsagePluginEngine {
  modelLabel?: string;
  acpHasEstimate?: boolean;
  acpMissingPrice?: boolean;
  source?: string;
  requestCount?: number;
  day: string;
  agentKind: UsageHistoryModel['agentKind'];
  model: string;
  money: RegionalMoney;
  apiMoney: RegionalMoney;
  subscriptionEstimateMoney: RegionalMoney;
  tokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreateTokens?: number;
}

export interface UsageHistoryDevice {
  deviceId: string;
  name: string;
  platform: string | null;
  isSelf: boolean;
  syncedAt: number | null;
  status: 'ok' | 'syncing' | 'offline' | 'remote-disabled' | 'unsupported' | 'error';
}

const DEVICE_STATUSES = new Set<UsageHistoryDevice['status']>([
  'ok',
  'syncing',
  'offline',
  'remote-disabled',
  'unsupported',
  'error',
]);

export interface UsageHistoryPayload {
  currencies?: MoneyCurrency[];
  generatedAt: number;
  todayKey: string;
  stale?: boolean;
  estimatesPending?: boolean;
  days: Array<{ day: string; money: RegionalMoney; tokens?: number }>;
  modelDaily: UsageHistoryModelDay[];
  models: UsageHistoryModel[];
  streak: { current: number; longest: number };
  totals: {
    today: RegionalMoney;
    last30Days: RegionalMoney;
    last30DaysWithEstimatedValue: RegionalMoney;
    last30DaysEstimatedValue: RegionalMoney;
    todayTokens: number;
    last30DaysTokens: number;
  };
  anomaly: { isAnomalous: boolean; trailing7DayAvg: RegionalMoney | null };
  devices?: UsageHistoryDevice[];
  activeComputersByYear?: Record<string, number>;
  providersByYear?: YearlyProviderCounts;
  devicesSyncing?: boolean;
  taskDaily?: Array<{ day: string; taskKey: string; tokens: number; auxiliaryTokens?: number }>;
  tasks?: UsageHistoryTask[];
}

export interface UsageHistoryTask {
  modelLabel?: string;
  taskKey: string;
  deviceId: string;
  sessionId: string;
  title: string;
  model: string;
  providerId: string | null;
  source?: string | null;
  contextTokens: number;
  contextWindow: number;
  lastActiveAt: number;
}

const HISTORY_WINDOW_DAYS = 140;
const MODEL_WINDOW_DAYS = 30;
const REFRESH_DEBOUNCE_MS = 2000;
const PEER_REFRESH_INTERVAL_MS = 60_000;
const PRICING_RETRY_DELAY_MS = 6000;
const STALE_RETRY_DELAY_MS = 800;
const STALE_RETRY_MAX_DELAY_MS = 30_000;
const SNAPSHOT_STORAGE_KEY = 'homeUsageDashboard.lastPayload.v3';
const LEGACY_SNAPSHOT_STORAGE_KEY = 'homeUsageDashboard.lastPayload';
const DEFAULT_SCOPE_KEY = 'anonymous';

function storageKeyForScope(scopeKey: string): string {
  return `${SNAPSHOT_STORAGE_KEY}.${encodeURIComponent(scopeKey)}`;
}

interface StoredUsageHistoryDay {
  day?: unknown;
  money?: unknown;
  costUsd?: unknown;
  tokens?: unknown;
}

interface StoredUsageHistoryModelDay {
  cacheUsageUnavailable?: unknown;
  cacheRateBasis?: { read?: unknown; prompt?: unknown };
  modelLabel?: unknown;
  engineName?: unknown;
  acpHasEstimate?: boolean;
  acpMissingPrice?: boolean;
  source?: unknown;
  providerId?: unknown;
  requestCount?: unknown;
  day?: unknown;
  agentKind?: unknown;
  model?: unknown;
  money?: unknown;
  amountUsd?: unknown;
  apiMoney?: unknown;
  apiCostUsd?: unknown;
  subscriptionEstimateMoney?: unknown;
  subscriptionEstimateUsd?: unknown;
  tokens?: unknown;
  inputTokens?: unknown;
  outputTokens?: unknown;
  cacheReadTokens?: unknown;
  cacheCreateTokens?: unknown;
}

interface StoredUsageHistoryModel {
  cacheUsageUnavailable?: unknown;
  cacheRateBasis?: { read?: unknown; prompt?: unknown };
  providerId?: unknown;
  modelLabel?: unknown;
  engineName?: unknown;
  acpMissingPrice?: boolean;
  agentKind?: unknown;
  model?: unknown;
  money?: unknown;
  costUsd?: unknown;
  estimatedMoney?: unknown;
  estimatedCostUsd?: unknown;
  inputTokens?: unknown;
  outputTokens?: unknown;
  cacheReadTokens?: unknown;
  cacheCreateTokens?: unknown;
}

interface StoredUsageHistoryPayload {
  currencies?: unknown;
  generatedAt?: unknown;
  todayKey?: unknown;
  stale?: unknown;
  estimatesPending?: unknown;
  days?: unknown;
  modelDaily?: unknown;
  models?: unknown;
  streak?: unknown;
  totals?: unknown;
  anomaly?: unknown;
  devices?: unknown;
  activeComputersByYear?: Record<string, number>;
  providersByYear?: YearlyProviderCounts;
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function isAgentKind(value: unknown): value is UsageHistoryModel['agentKind'] {
  return value === 'claude-code' || value === 'codex' || value === 'pi' ||
    value === 'acp' || value === 'media' || value === 'auxiliary';
}

function parseDevices(value: unknown): UsageHistoryDevice[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const devices: UsageHistoryDevice[] = [];
  for (const raw of value as Array<Record<string, unknown> | null>) {
    if (!raw || typeof raw.deviceId !== 'string' || typeof raw.name !== 'string') continue;
    const status = raw.status as UsageHistoryDevice['status'];
    devices.push({
      deviceId: raw.deviceId,
      name: raw.name,
      platform: typeof raw.platform === 'string' ? raw.platform : null,
      isSelf: raw.isSelf === true,
      syncedAt:
        typeof raw.syncedAt === 'number' &&
        Number.isFinite(raw.syncedAt) &&
        raw.syncedAt > 0 &&
        raw.syncedAt <= 8.64e15
          ? raw.syncedAt
          : null,
      status: DEVICE_STATUSES.has(status) && status !== 'syncing' ? status : 'offline',
    });
  }
  return devices;
}

function readSnapshot(scopeKey: string): UsageHistoryPayload | null {
  try {
    localStorage.removeItem(
      `${LEGACY_SNAPSHOT_STORAGE_KEY}.${encodeURIComponent(scopeKey)}`,
    );
    const raw = localStorage.getItem(storageKeyForScope(scopeKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredUsageHistoryPayload;
    if (!Array.isArray(parsed.days) || !Array.isArray(parsed.models)) return null;
    if (
      !parsed.totals ||
      typeof parsed.totals !== 'object' ||
      Array.isArray(parsed.totals) ||
      !parsed.streak ||
      typeof parsed.streak !== 'object' ||
      Array.isArray(parsed.streak) ||
      !parsed.anomaly ||
      typeof parsed.anomaly !== 'object' ||
      Array.isArray(parsed.anomaly)
    ) {
      return null;
    }
    const totals = parsed.totals as Record<string, unknown>;
    const streak = parsed.streak as Record<string, unknown>;
    const anomaly = parsed.anomaly as Record<string, unknown>;
    const legacyActual = (value: unknown): RegionalMoney =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? legacyUsdMoney(value)
        : zeroUsageMoney();
    const legacyEstimate = (value: unknown): RegionalMoney =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? usdMoney(value, 'value-estimate', 'subscription-value')
        : zeroUsageMoney('value-estimate');

    const days = (parsed.days as StoredUsageHistoryDay[])
      .filter((row) => typeof row?.day === 'string')
      .map((row) => ({
        day: row.day as string,
        money: normalizeRegionalMoney(row.money) ?? legacyActual(row.costUsd),
        tokens: finiteNumber(row.tokens),
      }));
    const modelDaily = (Array.isArray(parsed.modelDaily) ? parsed.modelDaily : [])
      .filter(
        (row: StoredUsageHistoryModelDay) =>
          typeof row?.day === 'string' &&
          typeof row.model === 'string' &&
          isAgentKind(row.agentKind),
      )
      .map((row: StoredUsageHistoryModelDay): UsageHistoryModelDay => ({
        day: row.day as string,
        agentKind: row.agentKind as UsageHistoryModelDay['agentKind'],
        ...(typeof row.source === 'string' ? { source: row.source.slice(0, 256) } : {}),
        ...(typeof row.providerId === 'string' ? { providerId: row.providerId.slice(0, 256) } : {}),
        ...(typeof row.requestCount === 'number' ? { requestCount: finiteNumber(row.requestCount) } : {}),
        ...(typeof row.modelLabel === 'string' ? { modelLabel: row.modelLabel.slice(0, 256) } : {}),
        ...(row.cacheUsageUnavailable === true ? {
          cacheUsageUnavailable: true as const,
          ...(row.cacheRateBasis ? { cacheRateBasis: {
            read: finiteNumber(row.cacheRateBasis.read),
            prompt: finiteNumber(row.cacheRateBasis.prompt),
          } } : {}),
        } : {}),
        ...(typeof row.engineName === 'string' ? { engineName: row.engineName.slice(0, 256) } : {}),
        model: row.model as string,
        money:
          normalizeRegionalMoney(row.money) ??
          (row.agentKind === 'codex'
            ? legacyEstimate(row.amountUsd)
            : legacyActual(row.amountUsd)),
        ...(row.agentKind === 'acp' ? { acpHasEstimate: row.acpHasEstimate === true, acpMissingPrice: row.acpMissingPrice ?? !row.acpHasEstimate } : {}),
        apiMoney: normalizeRegionalMoney(row.apiMoney) ?? legacyActual(row.apiCostUsd),
        subscriptionEstimateMoney:
          normalizeRegionalMoney(row.subscriptionEstimateMoney) ??
          legacyEstimate(row.subscriptionEstimateUsd),
        tokens: finiteNumber(row.tokens),
        ...(typeof row.inputTokens === 'number' && Number.isFinite(row.inputTokens)
          ? { inputTokens: row.inputTokens }
          : {}),
        ...(typeof row.outputTokens === 'number' && Number.isFinite(row.outputTokens)
          ? { outputTokens: row.outputTokens }
          : {}),
        ...(typeof row.cacheReadTokens === 'number' && Number.isFinite(row.cacheReadTokens)
          ? { cacheReadTokens: row.cacheReadTokens }
          : {}),
        ...(typeof row.cacheCreateTokens === 'number' && Number.isFinite(row.cacheCreateTokens)
          ? { cacheCreateTokens: row.cacheCreateTokens }
          : {}),
      }));
    const models = (parsed.models as StoredUsageHistoryModel[])
      .filter(
        (row) =>
          typeof row?.model === 'string' &&
          isAgentKind(row.agentKind),
      )
      .map((row): UsageHistoryModel => ({
        ...(typeof row.providerId === 'string' ? { providerId: row.providerId.slice(0, 256) } : {}),
        agentKind: row.agentKind as UsageHistoryModel['agentKind'],
        ...(typeof row.modelLabel === 'string' ? { modelLabel: row.modelLabel.slice(0, 256) } : {}),
        ...(row.cacheUsageUnavailable === true ? {
          cacheUsageUnavailable: true as const,
          ...(row.cacheRateBasis ? { cacheRateBasis: {
            read: finiteNumber(row.cacheRateBasis.read),
            prompt: finiteNumber(row.cacheRateBasis.prompt),
          } } : {}),
        } : {}),
        ...(typeof row.engineName === 'string' ? { engineName: row.engineName.slice(0, 256) } : {}),
        model: row.model as string,
        money: normalizeRegionalMoney(row.money) ?? legacyActual(row.costUsd),
        ...(row.acpMissingPrice ? { acpMissingPrice: true } : {}),
        estimatedMoney:
          normalizeRegionalMoney(row.estimatedMoney) ??
          (typeof row.estimatedCostUsd === 'number'
            ? legacyEstimate(row.estimatedCostUsd)
            : null),
        inputTokens: finiteNumber(row.inputTokens),
        outputTokens: finiteNumber(row.outputTokens),
        cacheReadTokens: finiteNumber(row.cacheReadTokens),
        cacheCreateTokens: finiteNumber(row.cacheCreateTokens),
      }));
    const today = normalizeRegionalMoney(totals.today) ?? legacyActual(totals.today);
    const last30Days =
      normalizeRegionalMoney(totals.last30Days) ?? legacyActual(totals.last30Days);
    const last30DaysEstimatedValue =
      normalizeRegionalMoney(totals.last30DaysEstimatedValue) ??
      legacyEstimate(totals.last30DaysEstimatedValue);
    const last30DaysWithEstimatedValue =
      normalizeRegionalMoney(totals.last30DaysWithEstimatedValue) ??
      (last30DaysEstimatedValue.amount > 0
        ? (addCompatibleRegionalMoney(
            [last30Days, last30DaysEstimatedValue],
          ) ?? last30Days)
        : last30Days);
    const trailing7DayAvg =
      anomaly.trailing7DayAvg === null
        ? null
        : normalizeRegionalMoney(anomaly.trailing7DayAvg) ??
          legacyActual(anomaly.trailing7DayAvg);

    const devices = parseDevices(parsed.devices);
    return {
      ...(Array.isArray(parsed.currencies) ? { currencies: parsed.currencies.filter((v): v is MoneyCurrency => v === 'USD' || v === 'CNY') } : {}),
      ...(devices ? { devices } : {}),
      ...(parsed.providersByYear ? { providersByYear: parsed.providersByYear } : {}),
      ...(parsed.activeComputersByYear ? { activeComputersByYear: parsed.activeComputersByYear } : {}),
      generatedAt: finiteNumber(parsed.generatedAt, Date.now()),
      todayKey: typeof parsed.todayKey === 'string' ? parsed.todayKey : '',
      stale: parsed.stale === true,
      estimatesPending: parsed.estimatesPending === true,
      days,
      modelDaily,
      models,
      streak: {
        current: finiteNumber(streak.current),
        longest: finiteNumber(streak.longest),
      },
      totals: {
        today,
        last30Days,
        last30DaysWithEstimatedValue,
        last30DaysEstimatedValue,
        todayTokens: finiteNumber(totals.todayTokens),
        last30DaysTokens: finiteNumber(totals.last30DaysTokens),
      },
      anomaly: {
        isAnomalous: anomaly.isAnomalous === true,
        trailing7DayAvg,
      },
    };
  } catch {
    return null;
  }
}

function writeSnapshot(scopeKey: string, p: UsageHistoryPayload): void {
  try {
    localStorage.setItem(storageKeyForScope(scopeKey), JSON.stringify(p));
  } catch {
  }
}

function serializeForCompare(p: UsageHistoryPayload): string {
  return JSON.stringify({ ...p, generatedAt: 0 });
}

interface UsageHistoryScopeState {
  generation?: number;
  cache: UsageHistoryPayload | null;
  cacheSerialized: string | null;
  inflight: Promise<UsageHistoryPayload | null> | null;
  loadSeq: number;
  pricingRetryDone: boolean;
  staleRetryTimer: ReturnType<typeof setTimeout> | null;
  staleRetryCount: number;
  pricingRetryTimer: ReturnType<typeof setTimeout> | null;
  listeners: Set<(p: UsageHistoryPayload | null) => void>;
  statusListeners: Set<(refreshing: boolean) => void>;
  refreshing: boolean;
  request: UsageHistoryRequest;
}

interface UsageHistoryRequest {
  currency?: MoneyCurrency;
  days: number | 'all';
  modelDays: number | 'all';
  allowPendingEstimates: boolean;
  device: string;
  includeTasks: boolean;
}

const scopes = new Map<string, UsageHistoryScopeState>();

function normalizeScopeKey(userId?: string | null): string {
  return userId || DEFAULT_SCOPE_KEY;
}

function getScope(
  scopeKey: string,
  request: UsageHistoryRequest = {
    days: HISTORY_WINDOW_DAYS,
    modelDays: MODEL_WINDOW_DAYS,
    allowPendingEstimates: false,
    device: 'local',
    includeTasks: false,
  },
): UsageHistoryScopeState {
  let state = scopes.get(scopeKey);
  if (!state) {
    const snapshot = readSnapshot(scopeKey);
    state = {
      cache: snapshot,
      cacheSerialized: snapshot ? serializeForCompare(snapshot) : null,
      inflight: null,
      loadSeq: 0,
      pricingRetryDone: false,
      staleRetryTimer: null,
      staleRetryCount: 0,
      pricingRetryTimer: null,
      listeners: new Set<(p: UsageHistoryPayload | null) => void>(),
      statusListeners: new Set<(refreshing: boolean) => void>(),
      refreshing: false,
      request,
    };
    scopes.set(scopeKey, state);
  }
  return state;
}

function cancelScopeTimers(scope: UsageHistoryScopeState): void {
  if (scope.staleRetryTimer) {
    clearTimeout(scope.staleRetryTimer);
    scope.staleRetryTimer = null;
  }
  if (scope.pricingRetryTimer) {
    clearTimeout(scope.pricingRetryTimer);
    scope.pricingRetryTimer = null;
  }
}

function deactivateScopeIfUnused(scope: UsageHistoryScopeState): void {
  if (scope.listeners.size > 0 || scope.statusListeners.size > 0) return;
  cancelScopeTimers(scope);
  scope.pricingRetryDone = false;
  scope.inflight = null;
  scope.loadSeq += 1;
  setRefreshing(scope, false);
}

function setRefreshing(scope: UsageHistoryScopeState, next: boolean): void {
  if (scope.refreshing === next) return;
  scope.refreshing = next;
  for (const fn of scope.statusListeners) fn(scope.refreshing);
}

async function load(scopeKey: string, opts?: { forceRefresh?: boolean; resetPricingRetry?: boolean }): Promise<UsageHistoryPayload | null> {
  const scope = getScope(scopeKey);
  if (scope.inflight && !opts?.forceRefresh) return scope.inflight;
  if (opts?.resetPricingRetry) scope.pricingRetryDone = false;
  const seq = ++scope.loadSeq;
  const getHistory = window.electronAPI?.maker?.usage?.getHistory;
  if (typeof getHistory !== 'function') return null;
  setRefreshing(scope, true);
  scope.inflight = window.electronAPI.maker.usage
    .getHistory({
      ...(scope.request.currency ? { currency: scope.request.currency } : {}),
      days: scope.request.days,
      modelDays: scope.request.modelDays,
      ...(scope.request.device === 'local' ? {} : { device: scope.request.device }),
      ...(scope.request.includeTasks ? { includeTasks: true } : {}),
      ...(opts?.forceRefresh ? { forceRefresh: true } : {}),
    })
    .then((res) => {
      if (seq === scope.loadSeq) scope.inflight = null;
      if (!res || typeof res !== 'object') return null;
      if (seq !== scope.loadSeq) return scope.cache;
      const next = res as UsageHistoryPayload;
      const nextForCache = { ...next, stale: false };
      const pending = next.stale || (scope.request.device !== 'local' && next.devicesSyncing);
      if (!pending) scope.staleRetryCount = 0;
      if (pending) {
        const nextSerialized = serializeForCompare(nextForCache);
        if (nextSerialized !== scope.cacheSerialized) {
          scope.cache = nextForCache;
          scope.cacheSerialized = nextSerialized;
          writeSnapshot(scopeKey, scope.cache);
          for (const fn of scope.listeners) fn(scope.cache);
        }
        if (!scope.staleRetryTimer) {
          const delay = Math.min(STALE_RETRY_DELAY_MS * 2 ** scope.staleRetryCount, STALE_RETRY_MAX_DELAY_MS);
          scope.staleRetryCount += 1;
          scope.staleRetryTimer = setTimeout(() => {
            scope.staleRetryTimer = null;
            if (scope.listeners.size === 0 && scope.statusListeners.size === 0) return;
            void load(scopeKey);
          }, delay);
        }
        return scope.cache;
      }
      if (next.estimatesPending) {
        if (!scope.pricingRetryDone) {
          scope.pricingRetryDone = true;
          scope.pricingRetryTimer = setTimeout(() => {
            scope.pricingRetryTimer = null;
            if (scope.listeners.size === 0 && scope.statusListeners.size === 0) return;
            void load(scopeKey, { forceRefresh: true });
          }, PRICING_RETRY_DELAY_MS);
        }
        if (!scope.request.allowPendingEstimates) return scope.cache;
      } else {
        scope.pricingRetryDone = false;
      }
      const nextSerialized = serializeForCompare(nextForCache);
      if (nextSerialized !== scope.cacheSerialized) {
        scope.cache = nextForCache;
        scope.cacheSerialized = nextSerialized;
        writeSnapshot(scopeKey, scope.cache);
        for (const fn of scope.listeners) fn(scope.cache);
      }
      return scope.cache;
    })
    .catch(() => {
      if (seq === scope.loadSeq) scope.inflight = null;
      return null;
    })
    .finally(() => {
      if (seq === scope.loadSeq && !scope.staleRetryTimer) setRefreshing(scope, false);
    });
  return scope.inflight;
}

const TASK_META_KEYS = ['title', 'status', 'model', 'providerId', 'source'] as const;

export type UsageHistoryWindow = number | 'all';

function normalizeWindow(value: UsageHistoryWindow | undefined, fallback: number): number | 'all' {
  if (value === 'all') return 'all';
  return Math.min(366, Math.max(1, Math.floor(value ?? fallback)));
}

function scopeKeyForRequest(scopeKey: string, request: UsageHistoryRequest): string {
  if (
    request.days === HISTORY_WINDOW_DAYS &&
    request.modelDays === MODEL_WINDOW_DAYS &&
    !request.allowPendingEstimates &&
    request.device === 'local' &&
    !request.includeTasks && !request.currency
  ) {
    return scopeKey;
  }
  const deviceSuffix = request.device === 'local' ? '' : `|device=${encodeURIComponent(request.device)}`;
  const taskSuffix = request.includeTasks ? '|tasks=1' : '';
  return `${scopeKey}|days=${request.days}|modelDays=${request.modelDays}|allowPendingEstimates=${request.allowPendingEstimates ? 1 : 0}${deviceSuffix}${taskSuffix}${request.currency ? '|currency=' + request.currency : ''}`;
}

export function useUsageHistory(opts?: {
  currency?: MoneyCurrency;
  paused?: boolean;
  userId?: string | null;
  days?: UsageHistoryWindow;
  modelDays?: UsageHistoryWindow;
  allowPendingEstimates?: boolean;
  device?: string;
  includeTasks?: boolean;
}): {
  history: UsageHistoryPayload | null;
  refreshing: boolean;
} {
  const generation = useOptionalDataOwnerGeneration();
  const paused = opts?.paused ?? false;
  const scopeKey = normalizeScopeKey(opts?.userId);
  const request: UsageHistoryRequest = {
    currency: opts?.currency,
    days: normalizeWindow(opts?.days, HISTORY_WINDOW_DAYS),
    modelDays: normalizeWindow(opts?.modelDays, MODEL_WINDOW_DAYS),
    allowPendingEstimates: opts?.allowPendingEstimates ?? false,
    device: opts?.device || 'local',
    includeTasks: opts?.includeTasks ?? false,
  };
  const scopedKey = scopeKeyForRequest(scopeKey, request);
  const scope = getScope(scopedKey, request);
  const [historyState, setHistoryState] = useState<{ scopeKey: string; value: UsageHistoryPayload | null }>(() => ({
    scopeKey: scopedKey,
    value: scope.cache,
  }));
  const [isRefreshing, setIsRefreshing] = useState(scope.cache === null || scope.refreshing);

  useEffect(() => {
    const activeScope = getScope(scopedKey, request);
    const setScopedHistory = (value: UsageHistoryPayload | null) => {
      setHistoryState({ scopeKey: scopedKey, value });
    };
    activeScope.listeners.add(setScopedHistory);
    activeScope.statusListeners.add(setIsRefreshing);
    setScopedHistory(activeScope.cache);
    const ownerChanged = activeScope.generation !== undefined && activeScope.generation !== generation;
    activeScope.generation = generation;
    void load(scopedKey, { forceRefresh: ownerChanged });
    setIsRefreshing(activeScope.refreshing);

    if (paused) {
      return () => {
        activeScope.listeners.delete(setScopedHistory);
        activeScope.statusListeners.delete(setIsRefreshing);
        deactivateScopeIfUnused(activeScope);
      };
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void load(scopedKey, { forceRefresh: true, resetPricingRetry: true });
      }, REFRESH_DEBOUNCE_MS);
    };
    const refreshTurnUsage = (_value: unknown, stamp?: unknown) => {
      if (isDataOwnerPushCurrent(stamp)) scheduleRefresh();
    };
    const offSpend = window.electronAPI.maker.usage.onTodaySpendChanged(refreshTurnUsage);
    const offTokens = window.electronAPI.maker.usage.onTodayTokensChanged(refreshTurnUsage);
    const offPricing = window.electronAPI.maker.usage.onModelPricingChanged(scheduleRefresh);
    let metaTimer: ReturnType<typeof setTimeout> | null = null;
    const onTaskMetaPatch = (_sessionId: string, patch: Partial<Session>) => {
      if (!TASK_META_KEYS.some((key) => key in patch)) return;
      if (metaTimer) clearTimeout(metaTimer);
      metaTimer = setTimeout(() => {
        metaTimer = null;
        void load(scopedKey);
      }, REFRESH_DEBOUNCE_MS);
    };
    const offLocalPatch = onSessionPatch(onTaskMetaPatch);
    const offPushPatch = window.electronAPI.localDb?.sessionsPush?.onPatched(
      ({ sessionId, patch }, stamp) => {
        if (isDataOwnerPushCurrent(stamp)) onTaskMetaPatch(sessionId, patch);
      },
    );
    const stopPeerPolling =
      request.device === 'local'
        ? null
        : startVisibleInterval(() => void load(scopedKey), PEER_REFRESH_INTERVAL_MS);

    return () => {
      activeScope.listeners.delete(setScopedHistory);
      activeScope.statusListeners.delete(setIsRefreshing);
      deactivateScopeIfUnused(activeScope);
      if (timer) clearTimeout(timer);
      if (metaTimer) clearTimeout(metaTimer);
      offLocalPatch();
      offPushPatch?.();
      offSpend();
      offTokens();
      offPricing();
      stopPeerPolling?.();
    };
  }, [paused, scopedKey, generation]);

  const history = historyState.scopeKey === scopedKey ? historyState.value : scope.cache;
  const refreshing =
    historyState.scopeKey === scopedKey ? isRefreshing : scope.cache === null || scope.refreshing;
  return { history, refreshing };
}
