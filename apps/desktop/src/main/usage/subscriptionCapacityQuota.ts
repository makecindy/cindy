/**
 * Lightweight quota observation & capacity estimate queries for local subscriptions.
 *
 * Kept intentionally free of pricing/catalog/override-store imports so account pool runtimes
 * (`subscription-accounts/runtime.ts`, `plugin-engine-accounts/runtime.ts`, `quota-overview/service.ts`)
 * stay decoupled from model-pricing modules.
 */
import type { GhostHarnessUsage } from '@cindy/plugin-protocol';
import { CODEX_DEFAULT_LIMIT_BUCKET, codexLimitBucketKey, GENERIC_BUCKET_KEYS, isCodexBucketStale, matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';
import {
  effectivePluginWindowMinutes,
  parsePluginQuotaWindowLabel,
  pluginQuotaWindowKind,
  selectPluginWindowsForModel,
  type PluginQuotaWindow,
} from '@cindy/maker-shared/plugin-engine-quota';
import {
  CAPACITY_FIVE_HOUR_POOL_KEY,
  CAPACITY_MONTHLY_POOL_KEY,
  CAPACITY_WEEKLY_POOL_KEY,
  capacityGroupPoolKey,
  capacityPoolKeyForWindow,
  capacityShortPoolKey,
  compactCapacityPoolLabel,
  computeCapacityEstimate,
  createWarmingCapacityEstimate,
  selectCodexCapacityWindow,
  type SubscriptionCapacityEstimate,
} from '@cindy/maker-shared/subscription-capacity';
import type { ProviderAccountUsageSnapshot } from '../../shared/providerAccountUsage.js';
import { kimiUsageWindowMinutes } from '../../shared/kimiCodingUsage.js';
import { opencodeGoUsageWindowMinutes } from '../../shared/opencodeGoUsage.js';
import { currentStepFunPlanBuckets } from '../../shared/stepFunPlanUsage.js';
import {
  isXaiWeeklyUsageCurrent,
  type ClaudeSubscriptionUsageSnapshot,
  type XaiSubscriptionUsageSnapshot,
} from '@cindy/maker-shared/subscription-usage';

import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { CHATGPT_MODEL_PREFIX, XAI_MODEL_PREFIX } from '../../shared/subscriptionModels.js';
import { isClaudeSubscriptionProviderId, isXaiSubscriptionProviderId } from '../maker-host/subscription-account-kind.js';
import type { MenubarSubscriptionInput } from '../menubar/snapshot.js';
import { parsePluginEngineProviderId, type PluginEngineProviderRef } from '../plugin-engine-accounts/ids.js';
import { readPluginEngineBinding, readPluginEnginePool } from '../plugin-engine-accounts/store.js';
import { providerAccounts, resolveSubscriptionPoolProvider, type SubscriptionPoolProviderRef } from '../subscription-accounts/placement.js';
import { readAccountBinding, readPool } from '../subscription-accounts/store.js';
import { SubscriptionCapacityStore } from './subscriptionCapacityStore.js';

const WEEK_MINUTES = 10_080;
const FIVE_HOUR_MINUTES = 300;
const MONTH_MINUTES = 30 * 1440;

export interface LiveCapacityWindow {
  poolKey: string;
  poolLabel?: string;
  windowMinutes: number;
  usedPercent: number;
  resetsAtMs: number | null;
  percentPrecision?: 'integer' | 'decimal';
}

export interface CodexCapacityWindowShape {
  usedPercent?: number;
  windowMinutes?: number | null;
  resetsAt?: number | null;
}

export interface CodexCapacityBucketShape {
  source?: string | null;
  limitId?: string | null;
  limitName?: string | null;
  updatedAt?: number | null;
  primary?: CodexCapacityWindowShape | null;
  secondary?: CodexCapacityWindowShape | null;
}

export type CodexCapacityUsageInput =
  | (CodexCapacityBucketShape & {
      buckets?: Record<string, CodexCapacityBucketShape> | null;
      appServerBuckets?: Record<string, CodexCapacityBucketShape> | null;
      webSnapshot?: CodexCapacityBucketShape | null;
    })
  | null
  | undefined;

const defaultStore = new SubscriptionCapacityStore();

let cachedPluginWindowsOwner = '';
const latestPluginWindowsByAccount = new Map<string, readonly PluginQuotaWindow[]>();

/** Local foreground turns per quota family. Quota snapshots that arrive mid-turn must not treat the
 * turn's own consumption as external usage; they hold the baseline until the turn is recorded. */
const CAPACITY_TURN_IN_FLIGHT_TTL_MS = 4 * 60 * 60_000;
let inFlightTurnsOwner = '';
const inFlightTurnBySession = new Map<string, { family: string; startedAtMs: number }>();

function capacityTurnFamily(
  providerId: string | null | undefined,
  model: string | null | undefined,
  agentKind: string | null | undefined,
): string | null {
  const id = providerId?.trim();
  // 订阅直连前缀说明这一轮实际走的是哪家的个人订阅，即使会话挂着别的供应商：
  // Claude Code 里跑 chatgpt/ 模型消耗的是 Codex 套餐。它与记轮次时的解析一致。
  const modelId = model?.trim() ?? '';
  if (!(id && parsePluginEngineProviderId(id))) {
    if (modelId.startsWith(CHATGPT_MODEL_PREFIX)) return 'codex';
    if (modelId.startsWith(XAI_MODEL_PREFIX)) return 'xai';
  }
  if (id) {
    const pluginRef = parsePluginEngineProviderId(id);
    if (pluginRef) return `plugin:${pluginRef.engineKey}`;
    if (isXaiSubscriptionProviderId(id)) return 'xai';
    if (isClaudeSubscriptionProviderId(id)) return 'claude';
    const poolRef = resolveSubscriptionPoolProvider(id);
    if (poolRef) return poolRef.kind === 'anthropic' ? 'claude' : 'codex';
    if (id === 'openai') return 'codex';
  }
  if (id && id !== 'xd') return null;
  // 默认路由没有显式供应商：与轮次落账的缺省一致，Claude 记 'anthropic'，Codex 走隐式订阅池。
  if (agentKind === 'claude-code') return 'claude';
  if (agentKind === 'codex') return 'codex';
  return null;
}

function currentInFlightTurns(
  nowMs = Date.now(),
): Map<string, { family: string; startedAtMs: number }> | null {
  let owner: string;
  try {
    owner = activeOwnerScopeKey();
  } catch {
    // Without a configured owner there is nothing to scope the markers to; hold no baseline.
    return null;
  }
  if (owner !== inFlightTurnsOwner) {
    inFlightTurnsOwner = owner;
    inFlightTurnBySession.clear();
  }
  // A turn whose end event was missed must not hold the baseline forever.
  for (const [sessionId, turn] of inFlightTurnBySession) {
    if (nowMs - turn.startedAtMs > CAPACITY_TURN_IN_FLIGHT_TTL_MS) inFlightTurnBySession.delete(sessionId);
  }
  return inFlightTurnBySession;
}

/** A foreground local turn started for this session's provider. */
export function markLocalCapacityTurnInFlight(
  sessionId: string | null | undefined,
  providerId: string | null | undefined,
  model?: string | null,
  agentKind?: string | null,
): void {
  const family = capacityTurnFamily(providerId, model, agentKind);
  if (!family || !sessionId) return;
  currentInFlightTurns()?.set(sessionId, { family, startedAtMs: Date.now() });
}

/** That turn settled (done, terminal error, stop or session close). */
export function clearLocalCapacityTurnInFlight(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  currentInFlightTurns()?.delete(sessionId);
}

function isLocalCapacityTurnInFlight(family: string | null): boolean {
  if (!family) return false;
  const turns = currentInFlightTurns();
  if (!turns) return false;
  for (const turn of turns.values()) {
    if (turn.family === family) return true;
  }
  return false;
}

function ensurePluginWindowsOwner(): void {
  const owner = activeOwnerScopeKey();
  if (owner !== cachedPluginWindowsOwner) {
    cachedPluginWindowsOwner = owner;
    latestPluginWindowsByAccount.clear();
  }
}

export function getSubscriptionCapacityStore(): SubscriptionCapacityStore {
  return defaultStore;
}

export function resolveObservedPluginCapacityPool(
  scopeKey: string,
  model: string,
  nowMs: number,
): Pick<LiveCapacityWindow, 'poolKey' | 'poolLabel'> | null | undefined {
  ensurePluginWindowsOwner();
  const cached = latestPluginWindowsByAccount.get(scopeKey);
  if (!cached) return undefined;
  const live = livePluginCapacityWindows(cached, nowMs);
  const pools = pluginCapacityWindows(live);
  const selected = selectPluginWindowsForModel(live, { id: model }, nowMs, { strictModelMatch: true });
  if (selected.windows.length === 0) return null;
  const groupKey = selected.groupName ? capacityGroupPoolKey(selected.groupName) : null;
  const pool = pools.length === 1 ? pools[0] : pools.find((entry) => entry.poolKey === groupKey);
  return pool ? { poolKey: pool.poolKey, poolLabel: pool.poolLabel } : null;
}

export function onSubscriptionCapacityChanged(listener: () => void): () => void {
  return defaultStore.subscribe(listener);
}

export function flushSubscriptionCapacityStore(): void {
  defaultStore.flush();
}

export function claudeCapacityAccountKey(accountId = 'default'): string {
  return `anthropic:${accountId || 'default'}`;
}

export function codexCapacityAccountKey(accountId = 'default'): string {
  return `openai:${accountId || 'default'}`;
}

export function pluginCapacityAccountKey(baseEngineKey: string, accountId = 'default'): string {
  return `plugin:${baseEngineKey}:${accountId || 'default'}`;
}

export function providerCapacityAccountKey(providerId: string): string {
  return `provider:${providerId}`;
}

/**
 * Verified per-credential scope key for coding-plan API-key providers (GLM, Kimi, OpenCode Go,
 * Bailian, StepFun). Scopes by `(providerId, agent, keyDigest)` so different engines on the same
 * provider or rotated API keys never mix calibration samples (never bare `provider:<id>`).
 */
export function codingPlanCapacityAccountKey(
  providerId: string,
  agent: string,
  keyDigest: string,
): string {
  return `coding:${providerId}:${agent}:${keyDigest}`;
}

export function xaiCapacityAccountKey(providerId: string): string {
  return providerCapacityAccountKey(providerId);
}

export function resolveLocalPluginAccountId(
  pluginRef: PluginEngineProviderRef,
  sessionId?: string | null,
): string | null {
  const binding = sessionId ? readPluginEngineBinding(pluginRef.engineKey, `task:${sessionId}`) : undefined;
  if (binding?.accountId) return binding.accountId;
  const pool = readPluginEnginePool(pluginRef.engineKey);
  if (pluginRef.suffix !== null) {
    const placed = pool?.accounts.filter((entry) => (pool.placement?.[entry.id] ?? null) === pluginRef.suffix) ?? [];
    return placed.length === 1 ? placed[0]!.id : null;
  }
  const active = pool?.accounts.filter((entry) => !entry.paused && (pool.placement?.[entry.id] ?? null) === null) ?? [];
  if (active.length >= 2) return null;
  if (active.length === 1) return active[0]!.id;
  return 'default';
}

export function resolveLocalSubscriptionAccountId(
  poolRef: SubscriptionPoolProviderRef,
  sessionId?: string | null,
): string | null {
  if (poolRef.apiKey) return null;
  const binding = sessionId ? readAccountBinding(`task:${sessionId}`, poolRef.kind) : undefined;
  if (binding?.accountId) return binding.accountId;
  if (poolRef.ownAccount) return poolRef.ownAccount;
  try {
    const pool = readPool(poolRef.kind);
    if (pool && pool.accounts.length > 0) {
      const placed = providerAccounts(poolRef.kind, pool.accounts, poolRef.providerId).filter((a) => !a.paused);
      if (placed.length === 1) return placed[0]!.id;
      if (placed.length > 1) return null;
    }
  } catch {
    // Unconfigured pool falls back to built-in default slot.
  }
  return 'default';
}

export function clearClaudeAccountCapacity(
  accountId: string,
  store: SubscriptionCapacityStore = defaultStore,
): boolean {
  return !isAppSessionBoundaryPending() && store.clearAccount(claudeCapacityAccountKey(accountId));
}

export function clearCodexAccountCapacity(
  accountId: string,
  store: SubscriptionCapacityStore = defaultStore,
): boolean {
  return !isAppSessionBoundaryPending() && store.clearAccount(codexCapacityAccountKey(accountId));
}

export function clearPluginEngineAccountCapacity(
  baseEngineKey: string,
  accountId: string,
  store: SubscriptionCapacityStore = defaultStore,
): void {
  if (isAppSessionBoundaryPending()) return;
  const scopeKey = pluginCapacityAccountKey(baseEngineKey, accountId);
  ensurePluginWindowsOwner();
  latestPluginWindowsByAccount.delete(scopeKey);
  store.clearAccount(scopeKey);
}

export function clearXaiAccountCapacity(
  providerId: string,
  store: SubscriptionCapacityStore = defaultStore,
): void {
  if (isAppSessionBoundaryPending()) return;
  if (store.clearAccount(xaiCapacityAccountKey(providerId))) store.flush();
}

function epochSecondsToMs(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value * 1000 : null;
}

function epochMs(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

export function extractClaudeCapacityWindows(
  snapshot: ClaudeSubscriptionUsageSnapshot | null | undefined,
  nowMs: number,
  options?: { includeShort?: boolean },
): LiveCapacityWindow[] {
  const out: LiveCapacityWindow[] = [];
  if (snapshot?.sevenDay && Number.isFinite(snapshot.sevenDay.utilization)) {
    const resetsAtMs = epochSecondsToMs(snapshot.sevenDay.resetsAt);
    if (resetsAtMs === null || resetsAtMs > nowMs) {
      out.push({
        poolKey: CAPACITY_WEEKLY_POOL_KEY,
        windowMinutes: WEEK_MINUTES,
        usedPercent: snapshot.sevenDay.utilization,
        resetsAtMs,
        percentPrecision: 'integer',
      });
    }
  }
  if (options?.includeShort && snapshot?.fiveHour && Number.isFinite(snapshot.fiveHour.utilization)) {
    const resetsAtMs = epochSecondsToMs(snapshot.fiveHour.resetsAt);
    if (resetsAtMs === null || resetsAtMs > nowMs) {
      out.push({
        poolKey: CAPACITY_FIVE_HOUR_POOL_KEY,
        windowMinutes: FIVE_HOUR_MINUTES,
        usedPercent: snapshot.fiveHour.utilization,
        resetsAtMs,
        percentPrecision: 'integer',
      });
    }
  }
  return out;
}

export function extractCodexCapacityWindows(
  codex: CodexCapacityUsageInput,
  nowMs: number,
  options?: { includeShort?: boolean },
): LiveCapacityWindow[] {
  if (!codex) return [];
  const buckets = codex.buckets ?? codex.appServerBuckets;
  const genericBucket = buckets && Object.keys(buckets).length > 0
    ? selectCodexGenericCapacityBucket(codex, null, nowMs)
    : codex;
  const primaryBucket = genericBucket ?? codex.webSnapshot;
  const chosen = selectCodexCapacityWindow(genericBucket, nowMs)
    ?? selectCodexCapacityWindow(codex.webSnapshot, nowMs);
  if (!chosen) return [];
  const { poolKey, windowMinutes, usedPercent, resetsAtMs } = chosen;
  const out: LiveCapacityWindow[] = [{ poolKey, windowMinutes, usedPercent, resetsAtMs, percentPrecision: 'integer' }];
  if (options?.includeShort && poolKey !== CAPACITY_FIVE_HOUR_POOL_KEY && primaryBucket) {
    for (const slot of ['primary', 'secondary'] as const) {
      const win = primaryBucket[slot];
      if (!win || typeof win.usedPercent !== 'number' || !Number.isFinite(win.usedPercent)) continue;
      const mins = typeof win.windowMinutes === 'number' && Number.isFinite(win.windowMinutes) && win.windowMinutes > 0
        ? win.windowMinutes
        : 0;
      if (mins <= 0 || mins > 6 * 60) continue;
      const shortResetMs = epochSecondsToMs(win.resetsAt);
      if (shortResetMs !== null && shortResetMs <= nowMs) continue;
      out.push({
        poolKey: CAPACITY_FIVE_HOUR_POOL_KEY,
        windowMinutes: mins,
        usedPercent: win.usedPercent,
        resetsAtMs: shortResetMs,
        percentPrecision: 'integer',
      });
      break;
    }
  }
  return out;
}

export function selectCodexGenericCapacityBucket(
  usage: CodexCapacityUsageInput,
  model: string | null,
  nowMs: number,
): CodexCapacityBucketShape | null {
  const buckets = usage?.buckets ?? usage?.appServerBuckets;
  if (!buckets) return null;
  const generic = buckets.codex ?? (Object.keys(buckets).every((key) => GENERIC_BUCKET_KEYS.has(key))
    ? buckets[CODEX_DEFAULT_LIMIT_BUCKET] : null);
  if (!generic || !GENERIC_BUCKET_KEYS.has(codexLimitBucketKey(generic))) return null;
  if (model && Object.entries(buckets).some(([key, bucket]) =>
    !GENERIC_BUCKET_KEYS.has(key) && !bucket.limitName?.trim() && !isCodexBucketStale(bucket, nowMs))) return null;
  return matchCodexBucketForModel(buckets, model, nowMs) === generic
    ? generic : null;
}

export function extractPluginCapacityWindows(
  usage: GhostHarnessUsage | null | undefined,
  nowMs: number,
  options?: { includeShort?: boolean },
): LiveCapacityWindow[] {
  return pluginCapacityWindows(livePluginCapacityWindows(usage?.windows, nowMs), options);
}

function livePluginCapacityWindows(
  windows: readonly PluginQuotaWindow[] | undefined,
  nowMs: number,
): PluginQuotaWindow[] {
  return (windows ?? []).filter(
    (row) =>
      typeof row.remainingPercent === 'number' &&
      Number.isFinite(row.remainingPercent) &&
      (row.resetsAt === undefined || row.resetsAt > nowMs),
  );
}

function pluginCapacityWindows(
  raw: readonly PluginQuotaWindow[],
  options?: { includeShort?: boolean },
): LiveCapacityWindow[] {
  if (raw.length === 0) return [];

  const grouped = new Map<string, { label: string; rows: PluginQuotaWindow[] }>();
  let allGrouped = true;
  for (const row of raw) {
    const parsed = parsePluginQuotaWindowLabel(row.label);
    if (!parsed.groupName) {
      allGrouped = false;
      break;
    }
    const label = compactCapacityPoolLabel(parsed.groupName);
    const poolKey = capacityGroupPoolKey(parsed.groupName);
    const entry = grouped.get(poolKey);
    if (entry) entry.rows.push(row);
    else grouped.set(poolKey, { label, rows: [row] });
  }

  const pickMainWindow = (rows: readonly PluginQuotaWindow[]): PluginQuotaWindow => {
    const weekly = rows.find((row) => pluginQuotaWindowKind(row) === 'week');
    if (weekly) return weekly;
    return rows.reduce((longest, row) => {
      const a = effectivePluginWindowMinutes(row) ?? 0;
      const b = effectivePluginWindowMinutes(longest) ?? 0;
      return a > b ? row : longest;
    });
  };

  const pickShortWindow = (rows: readonly PluginQuotaWindow[], main: PluginQuotaWindow): PluginQuotaWindow | null => {
    for (const row of rows) {
      if (row === main) continue;
      const mins = effectivePluginWindowMinutes(row);
      if (mins !== null && mins > 0 && mins <= 6 * 60) return row;
    }
    return null;
  };

  if (allGrouped && grouped.size >= 2) {
    const out: LiveCapacityWindow[] = [];
    for (const [poolKey, { label, rows }] of grouped) {
      const main = pickMainWindow(rows);
      out.push({
        poolKey,
        poolLabel: label,
        windowMinutes: effectivePluginWindowMinutes(main) ?? WEEK_MINUTES,
        usedPercent: Math.min(100, Math.max(0, 100 - main.remainingPercent)),
        resetsAtMs: epochMs(main.resetsAt),
      });
      if (options?.includeShort) {
        const shortWin = pickShortWindow(rows, main);
        if (shortWin) {
          out.push({
            poolKey: capacityShortPoolKey(poolKey),
            poolLabel: label,
            windowMinutes: effectivePluginWindowMinutes(shortWin) ?? FIVE_HOUR_MINUTES,
            usedPercent: Math.min(100, Math.max(0, 100 - shortWin.remainingPercent)),
            resetsAtMs: epochMs(shortWin.resetsAt),
          });
        }
      }
    }
    return out;
  }

  const main = pickMainWindow(raw);
  const windowMinutes = effectivePluginWindowMinutes(main) ?? WEEK_MINUTES;
  const mainPoolKey = capacityPoolKeyForWindow(windowMinutes);
  const out: LiveCapacityWindow[] = [
    {
      poolKey: mainPoolKey,
      windowMinutes,
      usedPercent: Math.min(100, Math.max(0, 100 - main.remainingPercent)),
      resetsAtMs: epochMs(main.resetsAt),
    },
  ];
  if (options?.includeShort && mainPoolKey !== CAPACITY_FIVE_HOUR_POOL_KEY) {
    const shortWin = pickShortWindow(raw, main);
    if (shortWin) {
      out.push({
        poolKey: CAPACITY_FIVE_HOUR_POOL_KEY,
        windowMinutes: effectivePluginWindowMinutes(shortWin) ?? FIVE_HOUR_MINUTES,
        usedPercent: Math.min(100, Math.max(0, 100 - shortWin.remainingPercent)),
        resetsAtMs: epochMs(shortWin.resetsAt),
      });
    }
  }
  return out;
}

export function extractXaiCapacityWindows(
  snapshot: XaiSubscriptionUsageSnapshot | null | undefined,
  nowMs: number,
): LiveCapacityWindow[] {
  if (!snapshot || !isXaiWeeklyUsageCurrent(snapshot, nowMs)) return [];
  if (typeof snapshot.creditUsagePercent !== 'number' || !Number.isFinite(snapshot.creditUsagePercent)) {
    return [];
  }
  const resetsAtMs = epochSecondsToMs(snapshot.resetsAt);
  if (resetsAtMs !== null && resetsAtMs <= nowMs) return [];
  return [
    {
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      windowMinutes: WEEK_MINUTES,
      usedPercent: snapshot.creditUsagePercent,
      resetsAtMs,
      percentPrecision: 'integer',
    },
  ];
}

/** Extracts live quota windows from coding-plan provider account snapshots (GLM, Kimi, OpenCode Go, Bailian, StepFun). */
export function extractProviderAccountCapacityWindows(
  snapshot: ProviderAccountUsageSnapshot | null | undefined,
  nowMs: number,
  options?: { includeShort?: boolean },
): LiveCapacityWindow[] {
  if (!snapshot) return [];
  const includeShort = options?.includeShort === true;
  const out: LiveCapacityWindow[] = [];

  if (snapshot.kind === 'zhipu-coding-plan-quota' && !snapshot.noPlan) {
    if (snapshot.weekly && Number.isFinite(snapshot.weekly.usedPercent)) {
      const resetsAtMs = epochMs(snapshot.weekly.resetsAt);
      if (resetsAtMs === null || resetsAtMs > nowMs) {
        out.push({
          poolKey: CAPACITY_WEEKLY_POOL_KEY,
          windowMinutes: WEEK_MINUTES,
          usedPercent: snapshot.weekly.usedPercent,
          resetsAtMs,
          percentPrecision: 'integer',
        });
      }
    }
    if ((includeShort || out.length === 0) && snapshot.fiveHour && Number.isFinite(snapshot.fiveHour.usedPercent)) {
      const resetsAtMs = epochMs(snapshot.fiveHour.resetsAt);
      if (resetsAtMs === null || resetsAtMs > nowMs) {
        out.push({
          poolKey: CAPACITY_FIVE_HOUR_POOL_KEY,
          windowMinutes: FIVE_HOUR_MINUTES,
          usedPercent: snapshot.fiveHour.usedPercent,
          resetsAtMs,
          percentPrecision: 'integer',
        });
      }
    }
    return out;
  }

  if (snapshot.kind === 'kimi-coding-quota') {
    for (const w of snapshot.windows) {
      if (!Number.isFinite(w.usedPercent)) continue;
      const resetsAtMs = epochMs(w.resetsAt);
      if (resetsAtMs !== null && resetsAtMs <= nowMs) continue;
      const mins = kimiUsageWindowMinutes(w.id) ?? (w.id === 'limit_5h' ? FIVE_HOUR_MINUTES : WEEK_MINUTES);
      const poolKey = capacityPoolKeyForWindow(mins);
      if (poolKey === CAPACITY_FIVE_HOUR_POOL_KEY && !includeShort && snapshot.windows.some((x) => x.id === 'limit_7d')) continue;
      if (!out.some((entry) => entry.poolKey === poolKey)) {
        out.push({
          poolKey,
          windowMinutes: mins,
          usedPercent: w.usedPercent,
          resetsAtMs,
          percentPrecision: 'integer',
        });
      }
    }
    return out;
  }

  if (snapshot.kind === 'opencode-go-quota') {
    for (const w of snapshot.windows) {
      if (!Number.isFinite(w.usedPercent)) continue;
      const resetsAtMs = epochMs(w.resetsAt);
      if (resetsAtMs !== null && resetsAtMs <= nowMs) continue;
      const mins = opencodeGoUsageWindowMinutes(w.id) ?? (w.id === 'rolling' ? FIVE_HOUR_MINUTES : WEEK_MINUTES);
      const poolKey = capacityPoolKeyForWindow(mins);
      if (poolKey === CAPACITY_FIVE_HOUR_POOL_KEY && !includeShort && snapshot.windows.some((x) => x.id === 'weekly')) continue;
      if (!out.some((entry) => entry.poolKey === poolKey)) {
        out.push({
          poolKey,
          windowMinutes: mins,
          usedPercent: w.usedPercent,
          resetsAtMs,
          percentPrecision: 'integer',
        });
      }
    }
    return out;
  }

  if (snapshot.kind === 'bailian-personal-quota') {
    if (Number.isFinite(snapshot.usedPercent)) {
      const resetsAtMs = epochMs(snapshot.resetsAt);
      if (resetsAtMs === null || resetsAtMs > nowMs) {
        out.push({
          poolKey: CAPACITY_MONTHLY_POOL_KEY,
          windowMinutes: MONTH_MINUTES,
          usedPercent: snapshot.usedPercent,
          resetsAtMs,
          percentPrecision: 'integer',
        });
      }
    }
    return out;
  }

  if (snapshot.kind === 'stepfun-plan-quota') {
    const active = currentStepFunPlanBuckets(snapshot, nowMs);
    if (active.length > 0) {
      // Pick the longest active subscription bucket (usually monthly or weekly cycle).
      const main = active.reduce((best, bucket) => {
        const bestEnd = best.resetsAt ?? best.expiresAt;
        const currEnd = bucket.resetsAt ?? bucket.expiresAt;
        return currEnd > bestEnd ? bucket : best;
      });
      const resetsAtMs = epochMs(main.resetsAt ?? main.expiresAt);
      const spanMinutes = resetsAtMs !== null && resetsAtMs > nowMs
        ? Math.max(WEEK_MINUTES, Math.round((resetsAtMs - nowMs) / 60_000))
        : MONTH_MINUTES;
      out.push({
        poolKey: capacityPoolKeyForWindow(spanMinutes),
        windowMinutes: spanMinutes,
        usedPercent: main.usedPercent,
        resetsAtMs,
        percentPrecision: 'integer',
      });
    }
    return out;
  }

  return out;
}

function observeLiveWindows(
  accountScopeKey: string,
  windows: readonly LiveCapacityWindow[],
  atMs: number,
  store: SubscriptionCapacityStore = defaultStore,
  family: string | null = null,
): void {
  if (isAppSessionBoundaryPending() || windows.length === 0) return;
  const localTurnInFlight = isLocalCapacityTurnInFlight(family);
  for (const w of windows) {
    store.observeQuota({
      accountScopeKey,
      poolKey: w.poolKey,
      ...(w.poolLabel ? { poolLabel: w.poolLabel } : {}),
      usedPercent: w.usedPercent,
      resetsAtMs: w.resetsAtMs,
      windowMinutes: w.windowMinutes,
      atMs,
      ...(w.percentPrecision ? { percentPrecision: w.percentPrecision } : {}),
      ...(localTurnInFlight ? { localTurnInFlight } : {}),
    });
  }
}

export function observeClaudeCapacityQuota(
  accountId: string,
  snapshot: ClaudeSubscriptionUsageSnapshot | null | undefined,
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
): void {
  observeLiveWindows(
    claudeCapacityAccountKey(accountId),
    extractClaudeCapacityWindows(snapshot, nowMs, { includeShort: true }),
    nowMs,
    store,
    'claude',
  );
}

export function observeCodexCapacityQuota(
  accountId: string,
  codex: CodexCapacityUsageInput,
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
): void {
  observeLiveWindows(
    codexCapacityAccountKey(accountId),
    extractCodexCapacityWindows(codex, nowMs, { includeShort: true }),
    nowMs,
    store,
    'codex',
  );
}

export function observeCodexProviderCapacityQuota(
  providerId: string | null | undefined,
  codex: CodexCapacityUsageInput,
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
): void {
  const effectiveProvider = providerId?.trim() || 'openai';
  if (!codex?.limitId && codex?.source !== 'openai-web' && !codex?.buckets && !codex?.appServerBuckets && !codex?.webSnapshot) return;
  const poolRef = resolveSubscriptionPoolProvider(effectiveProvider);
  if (poolRef) {
    const accountId = resolveLocalSubscriptionAccountId(poolRef);
    if (!accountId) return;
    observeCodexCapacityQuota(accountId, codex, nowMs, store);
    return;
  }
  if (effectiveProvider === 'openai') {
    observeCodexCapacityQuota('default', codex, nowMs, store);
  }
}

export function clearCodexProviderCapacityQuota(
  providerId: string | null | undefined,
  store: SubscriptionCapacityStore = defaultStore,
): void {
  const effectiveProvider = providerId?.trim() || 'openai';
  const poolRef = resolveSubscriptionPoolProvider(effectiveProvider);
  if (poolRef) {
    const accountId = resolveLocalSubscriptionAccountId(poolRef);
    if (accountId) clearCodexAccountCapacity(accountId, store);
    return;
  }
  if (effectiveProvider === 'openai') {
    clearCodexAccountCapacity('default', store);
  }
}

export function observePluginEngineCapacityQuota(
  baseEngineKey: string,
  accountId: string,
  usage: GhostHarnessUsage | null | undefined,
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
): void {
  if (isAppSessionBoundaryPending() || !usage) return;
  const scopeKey = pluginCapacityAccountKey(baseEngineKey, accountId);
  ensurePluginWindowsOwner();
  if (usage.windows?.length) {
    latestPluginWindowsByAccount.set(scopeKey, usage.windows);
  }
  observeLiveWindows(
    scopeKey,
    extractPluginCapacityWindows(usage, nowMs, { includeShort: true }),
    nowMs,
    store,
    `plugin:${baseEngineKey}`,
  );
}

export function observeXaiCapacityQuota(
  providerId: string,
  snapshot: XaiSubscriptionUsageSnapshot | null | undefined,
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
): void {
  observeLiveWindows(xaiCapacityAccountKey(providerId), extractXaiCapacityWindows(snapshot, nowMs), nowMs, store, 'xai');
}

export function observeProviderAccountCapacityQuota(
  providerId: string,
  snapshot: ProviderAccountUsageSnapshot | null | undefined,
  nowMs = Date.now(),
  identity?: { agent: string; keyDigest: string },
  store: SubscriptionCapacityStore = defaultStore,
): void {
  if (!providerId.trim() || !identity?.agent || !identity?.keyDigest) return;
  const windows = extractProviderAccountCapacityWindows(snapshot, nowMs, { includeShort: true });
  if (windows.length === 0) return;
  observeLiveWindows(
    codingPlanCapacityAccountKey(providerId, identity.agent, identity.keyDigest),
    windows,
    nowMs,
    store,
    `coding:${providerId}:${identity.agent}`,
  );
}

export function readCapacityEstimatesForWindows(
  accountScopeKey: string,
  liveWindows: readonly LiveCapacityWindow[],
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
): SubscriptionCapacityEstimate[] {
  if (isAppSessionBoundaryPending()) return [];
  if (liveWindows.length === 0) {
    return store.readPoolRecords(accountScopeKey).map((record) => computeCapacityEstimate(record, { nowMs }));
  }
  return liveWindows.map((w) => {
    const remainingPercent = Math.min(100, Math.max(0, 100 - w.usedPercent));
    const existing = store.readEstimate(accountScopeKey, w.poolKey, { remainingPercent, nowMs });
    if (existing) {
      return {
        ...existing,
        ...(w.poolLabel && !existing.poolLabel ? { poolLabel: w.poolLabel } : {}),
        windowMinutes: w.windowMinutes,
      };
    }
    return createWarmingCapacityEstimate({
      poolKey: w.poolKey,
      ...(w.poolLabel ? { poolLabel: w.poolLabel } : {}),
      windowMinutes: w.windowMinutes,
      remainingPercent,
      updatedAtMs: nowMs,
    });
  });
}

export function readMenubarCapacityEstimates(
  source: MenubarSubscriptionInput,
  nowMs: number,
  store: SubscriptionCapacityStore = defaultStore,
): SubscriptionCapacityEstimate[] {
  if (source.pooled || source.device || source.shared) return [];
  const limits = source.windows.filter((window) => window.kind !== 'scoped' &&
    (window.resetsAtMs === null || window.resetsAtMs > nowMs));
  if (limits.length === 0) return [];
  if (source.family === 'plugin') {
    const ref = parsePluginEngineProviderId(source.providerId);
    if (!ref) return [];
    const windows = limits.map((window) => ({
      label: window.displayLabel ?? window.label ?? '',
      remainingPercent: 100 - window.usedPercent,
      windowMinutes: window.windowMinutes,
      ...(window.resetsAtMs !== null ? { resetsAt: window.resetsAtMs } : {}),
    }));
    return readCapacityEstimatesForWindows(
      pluginCapacityAccountKey(ref.engineKey), pluginCapacityWindows(windows), nowMs, store,
    );
  }
  const scopeKey = source.family === 'claude' ? claudeCapacityAccountKey()
    : source.family === 'codex' ? codexCapacityAccountKey()
    : source.family === 'grok' && isXaiSubscriptionProviderId(source.providerId) ? xaiCapacityAccountKey(source.providerId)
    : null;
  if (!scopeKey) return [];
  const main = limits.find((window) => window.kind === 'week') ?? limits.reduce((longest, window) =>
    window.windowMinutes > longest.windowMinutes ? window : longest);
  const windowMinutes = main.windowMinutes || WEEK_MINUTES;
  return readCapacityEstimatesForWindows(scopeKey, [{
    poolKey: capacityPoolKeyForWindow(windowMinutes),
    windowMinutes,
    usedPercent: main.usedPercent,
    resetsAtMs: main.resetsAtMs,
  }], nowMs, store);
}

export function readClaudeCapacityEstimates(
  accountId: string,
  snapshot: ClaudeSubscriptionUsageSnapshot | null | undefined,
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
  options?: { includeShort?: boolean },
): SubscriptionCapacityEstimate[] {
  return readCapacityEstimatesForWindows(
    claudeCapacityAccountKey(accountId),
    extractClaudeCapacityWindows(snapshot, nowMs, options),
    nowMs,
    store,
  );
}

export function readCodexCapacityEstimates(
  accountId: string,
  codex: CodexCapacityUsageInput,
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
  options?: { includeShort?: boolean },
): SubscriptionCapacityEstimate[] {
  return readCapacityEstimatesForWindows(
    codexCapacityAccountKey(accountId),
    extractCodexCapacityWindows(codex, nowMs, options),
    nowMs,
    store,
  );
}

export function readPluginEngineCapacityEstimates(
  baseEngineKey: string,
  accountId: string,
  usage: GhostHarnessUsage | null | undefined,
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
  options?: { includeShort?: boolean },
): SubscriptionCapacityEstimate[] {
  return readCapacityEstimatesForWindows(
    pluginCapacityAccountKey(baseEngineKey, accountId),
    extractPluginCapacityWindows(usage, nowMs, options),
    nowMs,
    store,
  );
}

export function readSubscriptionCapacityForTarget(
  query: { providerId?: string | null; sessionId?: string | null },
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
): SubscriptionCapacityEstimate[] {
  if (isAppSessionBoundaryPending()) return [];
  const providerId =
    typeof query.providerId === 'string' && query.providerId.trim() ? query.providerId.trim() : null;
  if (!providerId || providerId === 'xd') return [];
  const sessionId =
    typeof query.sessionId === 'string' && query.sessionId.trim() ? query.sessionId.trim() : null;

  let accountScopeKey: string | null = null;
  const pluginRef = parsePluginEngineProviderId(providerId);
  if (pluginRef) {
    const accountId = resolveLocalPluginAccountId(pluginRef, sessionId);
    if (!accountId) return [];
    accountScopeKey = pluginCapacityAccountKey(pluginRef.engineKey, accountId);
  } else {
    const poolRef = resolveSubscriptionPoolProvider(providerId);
    if (poolRef) {
      const accountId = resolveLocalSubscriptionAccountId(poolRef, sessionId);
      if (!accountId) return [];
      accountScopeKey =
        poolRef.kind === 'anthropic'
          ? claudeCapacityAccountKey(accountId)
          : codexCapacityAccountKey(accountId);
    } else if (isClaudeSubscriptionProviderId(providerId)) {
      const binding = sessionId ? readAccountBinding(`task:${sessionId}`, 'anthropic') : undefined;
      accountScopeKey = claudeCapacityAccountKey(binding?.accountId ?? 'default');
    } else if (isXaiSubscriptionProviderId(providerId)) {
      accountScopeKey = xaiCapacityAccountKey(providerId);
    }
  }

  if (!accountScopeKey) return [];
  return store
    .readPoolRecords(accountScopeKey)
    .map((record) => computeCapacityEstimate(record, { nowMs }));
}
