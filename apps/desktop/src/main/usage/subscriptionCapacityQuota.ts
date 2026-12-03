/**
 * Lightweight quota observation & capacity estimate queries for local subscriptions.
 *
 * Kept intentionally free of pricing/catalog/override-store imports so account pool runtimes
 * (`subscription-accounts/runtime.ts`, `plugin-engine-accounts/runtime.ts`, `provider-account-usage.ts`,
 * `quota-overview/service.ts`) stay decoupled from model-pricing modules.
 */
import type { GhostHarnessUsage } from '@cindy/plugin-protocol';
import { matchCodexBucketForModel } from '@cindy/maker-shared/codex-usage-buckets';
import {
  effectivePluginWindowMinutes,
  parsePluginQuotaWindowLabel,
  pluginQuotaWindowKind,
  type PluginQuotaWindow,
} from '@cindy/maker-shared/plugin-engine-quota';
import {
  CAPACITY_MONTHLY_POOL_KEY,
  CAPACITY_WEEKLY_POOL_KEY,
  capacityGroupPoolKey,
  compactCapacityPoolLabel,
  computeCapacityEstimate,
  createWarmingCapacityEstimate,
  type SubscriptionCapacityEstimate,
} from '@cindy/maker-shared/subscription-capacity';
import {
  isXaiWeeklyUsageCurrent,
  type ClaudeSubscriptionUsageSnapshot,
  type XaiSubscriptionUsageSnapshot,
} from '@cindy/maker-shared/subscription-usage';

import type { KimiCodingUsageSnapshot } from '../../shared/kimiCodingUsage.js';
import { kimiUsageWindowMinutes } from '../../shared/kimiCodingUsage.js';
import type { OpenCodeGoUsageSnapshot } from '../../shared/opencodeGoUsage.js';
import type { ZhipuCodingPlanQuotaSnapshot } from '../../shared/providerAccountUsage.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { isClaudeSubscriptionProviderId } from '../maker-host/subscription-account-kind.js';
import { parsePluginEngineProviderId } from '../plugin-engine-accounts/ids.js';
import { readPluginEngineBinding } from '../plugin-engine-accounts/store.js';
import { resolveSubscriptionPoolProvider } from '../subscription-accounts/placement.js';
import { readAccountBinding } from '../subscription-accounts/store.js';
import { SubscriptionCapacityStore } from './subscriptionCapacityStore.js';

const WEEK_MINUTES = 10_080;
const MONTH_MINUTES = 43_200;

export interface LiveCapacityWindow {
  poolKey: string;
  poolLabel?: string;
  windowMinutes: number;
  usedPercent: number;
  resetsAtMs: number | null;
}

export interface CodexCapacityWindowShape {
  usedPercent?: number | null;
  windowMinutes?: number | null;
  resetsAt?: number | null;
}

export interface CodexCapacityBucketShape {
  limitId?: string | null;
  limitName?: string | null;
  updatedAt?: number | null;
  primary?: CodexCapacityWindowShape | null;
  secondary?: CodexCapacityWindowShape | null;
}

export type CodexCapacityUsageInput =
  | {
      buckets?: Record<string, CodexCapacityBucketShape> | null;
      appServerBuckets?: Record<string, CodexCapacityBucketShape> | null;
      primary?: CodexCapacityWindowShape | null;
      secondary?: CodexCapacityWindowShape | null;
    }
  | null
  | undefined;

const defaultStore = new SubscriptionCapacityStore();

let cachedPluginWindowsOwner = '';
const latestPluginWindowsByAccount = new Map<string, readonly PluginQuotaWindow[]>();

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

export function readCachedPluginCapacityWindows(scopeKey: string): readonly PluginQuotaWindow[] | undefined {
  ensurePluginWindowsOwner();
  return latestPluginWindowsByAccount.get(scopeKey);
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

function epochSecondsToMs(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value * 1000 : null;
}

function epochMs(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

export function extractClaudeCapacityWindows(
  snapshot: ClaudeSubscriptionUsageSnapshot | null | undefined,
  nowMs: number,
): LiveCapacityWindow[] {
  if (!snapshot?.sevenDay || !Number.isFinite(snapshot.sevenDay.utilization)) return [];
  const resetsAtMs = epochSecondsToMs(snapshot.sevenDay.resetsAt);
  if (resetsAtMs !== null && resetsAtMs <= nowMs) return [];
  return [
    {
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      windowMinutes: WEEK_MINUTES,
      usedPercent: snapshot.sevenDay.utilization,
      resetsAtMs,
    },
  ];
}

export function extractCodexCapacityWindows(
  codex: CodexCapacityUsageInput,
  nowMs: number,
): LiveCapacityWindow[] {
  if (!codex) return [];
  const rawBuckets = codex.buckets ?? codex.appServerBuckets ?? null;
  const bucket: CodexCapacityBucketShape | null | undefined = rawBuckets
    ? matchCodexBucketForModel(
        rawBuckets as Record<
          string,
          {
            limitId?: string | null;
            limitName?: string | null;
            updatedAt?: number | null;
            primary?: { usedPercent?: number; windowMinutes?: number | null; resetsAt?: number | null } | null;
            secondary?: { usedPercent?: number; windowMinutes?: number | null; resetsAt?: number | null } | null;
          }
        >,
        undefined,
        nowMs,
      ) ?? codex
    : codex;
  if (!bucket) return [];
  const candidates = [bucket.secondary, bucket.primary].filter(
    (w): w is CodexCapacityWindowShape & { usedPercent: number } =>
      Boolean(w && typeof w.usedPercent === 'number' && Number.isFinite(w.usedPercent)),
  );
  if (candidates.length === 0) return [];
  const weekly = candidates.find((w) => w.windowMinutes === WEEK_MINUTES);
  const chosen =
    weekly ??
    candidates.reduce((longest, w) =>
      (w.windowMinutes ?? 0) > (longest.windowMinutes ?? 0) ? w : longest,
    );
  const resetsAtMs = epochSecondsToMs(chosen.resetsAt);
  if (resetsAtMs !== null && resetsAtMs <= nowMs) return [];
  return [
    {
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      windowMinutes: chosen.windowMinutes && chosen.windowMinutes > 0 ? chosen.windowMinutes : WEEK_MINUTES,
      usedPercent: chosen.usedPercent,
      resetsAtMs,
    },
  ];
}

export function extractPluginCapacityWindows(
  usage: GhostHarnessUsage | null | undefined,
  nowMs: number,
): LiveCapacityWindow[] {
  const raw = (usage?.windows ?? []).filter(
    (row) =>
      typeof row.remainingPercent === 'number' &&
      Number.isFinite(row.remainingPercent) &&
      (row.resetsAt === undefined || row.resetsAt > nowMs),
  );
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
    }
    return out;
  }

  const main = pickMainWindow(raw);
  return [
    {
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      windowMinutes: effectivePluginWindowMinutes(main) ?? WEEK_MINUTES,
      usedPercent: Math.min(100, Math.max(0, 100 - main.remainingPercent)),
      resetsAtMs: epochMs(main.resetsAt),
    },
  ];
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
    },
  ];
}

export function extractZhipuCapacityWindows(
  snapshot: ZhipuCodingPlanQuotaSnapshot | null | undefined,
  nowMs: number,
): LiveCapacityWindow[] {
  if (!snapshot || snapshot.noPlan) return [];
  const chosen = snapshot.weekly ?? snapshot.fiveHour;
  if (!chosen || !Number.isFinite(chosen.usedPercent)) return [];
  const resetsAtMs = epochMs(chosen.resetsAt);
  if (resetsAtMs !== null && resetsAtMs <= nowMs) return [];
  return [
    {
      poolKey: CAPACITY_WEEKLY_POOL_KEY,
      windowMinutes: snapshot.weekly ? WEEK_MINUTES : 300,
      usedPercent: chosen.usedPercent,
      resetsAtMs,
    },
  ];
}

export function extractKimiCapacityWindows(
  snapshot: KimiCodingUsageSnapshot | null | undefined,
  nowMs: number,
): LiveCapacityWindow[] {
  if (!snapshot?.windows.length) return [];
  const live = snapshot.windows.filter((w) => w.resetsAt === null || w.resetsAt > nowMs);
  if (live.length === 0) return [];
  const weekly = live.find((w) => kimiUsageWindowMinutes(w.id) === WEEK_MINUTES);
  const monthly = live.find((w) => w.id.includes('month'));
  const chosen = weekly ?? monthly ?? live[0]!;
  const minutes = kimiUsageWindowMinutes(chosen.id) ?? (monthly ? MONTH_MINUTES : WEEK_MINUTES);
  return [
    {
      poolKey: weekly ? CAPACITY_WEEKLY_POOL_KEY : monthly ? CAPACITY_MONTHLY_POOL_KEY : CAPACITY_WEEKLY_POOL_KEY,
      windowMinutes: minutes,
      usedPercent: chosen.usedPercent,
      resetsAtMs: epochMs(chosen.resetsAt),
    },
  ];
}

export function extractOpenCodeGoCapacityWindows(
  snapshot: OpenCodeGoUsageSnapshot | null | undefined,
  nowMs: number,
): LiveCapacityWindow[] {
  if (!snapshot?.windows.length) return [];
  const live = snapshot.windows.filter((w) => w.resetsAt === null || w.resetsAt > nowMs);
  if (live.length === 0) return [];
  const weekly = live.find((w) => w.id === 'weekly');
  const monthly = live.find((w) => w.id === 'monthly');
  const chosen = weekly ?? monthly ?? live[0]!;
  return [
    {
      poolKey: weekly ? CAPACITY_WEEKLY_POOL_KEY : monthly ? CAPACITY_MONTHLY_POOL_KEY : CAPACITY_WEEKLY_POOL_KEY,
      windowMinutes: chosen.id === 'weekly' ? WEEK_MINUTES : chosen.id === 'monthly' ? MONTH_MINUTES : 300,
      usedPercent: chosen.usedPercent,
      resetsAtMs: epochMs(chosen.resetsAt),
    },
  ];
}

function observeLiveWindows(
  accountScopeKey: string,
  windows: readonly LiveCapacityWindow[],
  atMs: number,
  store: SubscriptionCapacityStore = defaultStore,
): void {
  if (isAppSessionBoundaryPending() || windows.length === 0) return;
  for (const w of windows) {
    store.observeQuota({
      accountScopeKey,
      poolKey: w.poolKey,
      ...(w.poolLabel ? { poolLabel: w.poolLabel } : {}),
      usedPercent: w.usedPercent,
      resetsAtMs: w.resetsAtMs,
      windowMinutes: w.windowMinutes,
      atMs,
    });
  }
}

export function observeClaudeCapacityQuota(
  accountId: string,
  snapshot: ClaudeSubscriptionUsageSnapshot | null | undefined,
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
): void {
  observeLiveWindows(claudeCapacityAccountKey(accountId), extractClaudeCapacityWindows(snapshot, nowMs), nowMs, store);
}

export function observeCodexCapacityQuota(
  accountId: string,
  codex: CodexCapacityUsageInput,
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
): void {
  observeLiveWindows(codexCapacityAccountKey(accountId), extractCodexCapacityWindows(codex, nowMs), nowMs, store);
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
  observeLiveWindows(scopeKey, extractPluginCapacityWindows(usage, nowMs), nowMs, store);
}

export function observeXaiCapacityQuota(
  providerId: string,
  snapshot: XaiSubscriptionUsageSnapshot | null | undefined,
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
): void {
  observeLiveWindows(providerCapacityAccountKey(providerId || 'xai'), extractXaiCapacityWindows(snapshot, nowMs), nowMs, store);
}

export function observeZhipuCapacityQuota(
  providerId: string,
  snapshot: ZhipuCodingPlanQuotaSnapshot | null | undefined,
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
): void {
  observeLiveWindows(providerCapacityAccountKey(providerId), extractZhipuCapacityWindows(snapshot, nowMs), nowMs, store);
}

export function observeKimiCapacityQuota(
  providerId: string,
  snapshot: KimiCodingUsageSnapshot | null | undefined,
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
): void {
  observeLiveWindows(providerCapacityAccountKey(providerId), extractKimiCapacityWindows(snapshot, nowMs), nowMs, store);
}

export function observeOpenCodeGoCapacityQuota(
  providerId: string,
  snapshot: OpenCodeGoUsageSnapshot | null | undefined,
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
): void {
  observeLiveWindows(providerCapacityAccountKey(providerId), extractOpenCodeGoCapacityWindows(snapshot, nowMs), nowMs, store);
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

export function readClaudeCapacityEstimates(
  accountId: string,
  snapshot: ClaudeSubscriptionUsageSnapshot | null | undefined,
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
): SubscriptionCapacityEstimate[] {
  return readCapacityEstimatesForWindows(
    claudeCapacityAccountKey(accountId),
    extractClaudeCapacityWindows(snapshot, nowMs),
    nowMs,
    store,
  );
}

export function readCodexCapacityEstimates(
  accountId: string,
  codex: CodexCapacityUsageInput,
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
): SubscriptionCapacityEstimate[] {
  return readCapacityEstimatesForWindows(
    codexCapacityAccountKey(accountId),
    extractCodexCapacityWindows(codex, nowMs),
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
): SubscriptionCapacityEstimate[] {
  return readCapacityEstimatesForWindows(
    pluginCapacityAccountKey(baseEngineKey, accountId),
    extractPluginCapacityWindows(usage, nowMs),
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

  let accountScopeKey: string;
  const pluginRef = parsePluginEngineProviderId(providerId);
  if (pluginRef) {
    const binding = sessionId ? readPluginEngineBinding(pluginRef.engineKey, `task:${sessionId}`) : undefined;
    accountScopeKey = pluginCapacityAccountKey(pluginRef.engineKey, binding?.accountId ?? 'default');
  } else {
    const poolRef = resolveSubscriptionPoolProvider(providerId);
    if (poolRef) {
      const binding = sessionId ? readAccountBinding(`task:${sessionId}`, poolRef.kind) : undefined;
      const accountId = binding?.accountId ?? 'default';
      accountScopeKey =
        poolRef.kind === 'anthropic'
          ? claudeCapacityAccountKey(accountId)
          : codexCapacityAccountKey(accountId);
    } else if (isClaudeSubscriptionProviderId(providerId)) {
      const binding = sessionId ? readAccountBinding(`task:${sessionId}`, 'anthropic') : undefined;
      accountScopeKey = claudeCapacityAccountKey(binding?.accountId ?? 'default');
    } else {
      accountScopeKey = providerCapacityAccountKey(providerId);
    }
  }

  return store
    .readPoolRecords(accountScopeKey)
    .map((record) => computeCapacityEstimate(record, { nowMs }));
}
