import { mayRecordTurnUsage, turnUsageAdmission } from './usage/turnUsageAdmission.js';
import { modelUsageTokenCount } from './usage/modelUsageDelta.js';
import { createXaiRateLimitPublisher } from './usage/xaiRateLimits.js';
export { USAGE_XAI_RATE_LIMIT_CHANGED, USAGE_XAI_PROVIDER_RATE_LIMIT_CHANGED } from './usage/xaiRateLimits.js';

import { BrowserWindow, getTokenOwnerLifetime } from './usageBroadcastPorts.js';

import { isTrustedAppRendererWindow } from './usageBroadcastPorts.js';

import { incrementDailySpend, getTodaySpend, localDayKey } from './localDb/dailySpend';
import { getGatewayModelPricing } from './usageBroadcastPorts.js';
import type { XaiRateLimitSnapshot } from '../shared/xaiRateLimit';
import { incrementDailyModelUsage, type DailyModelUsageDelta } from './localDb/dailyModelUsage';
import { incrementDailySessionUsage } from './localDb/dailySessionUsage';
import { getCurrentDbClientUserId, getDbClient } from './localDb/client/current';
import {
  readStoredLegacyAccountUsage as readStoredAccountUsage,
  writeStoredLegacyAccountUsage as writeStoredAccountUsage,
} from './usage/accountUsageStorage.js';
import { readLegacyCodexAccountId, readPool } from './subscription-accounts/store.js';
import {
  mergeClaudeSubscriptionUsageSnapshot,
  type ClaudeSubscriptionUsageSnapshot,
} from '../shared/claudeSubscriptionUsage';
import type { XaiSubscriptionUsageSnapshot } from '../shared/xaiSubscriptionUsage';
import type { AgentKind } from '@cindy/maker-core';

import {
  UNSAFE_BUCKET_KEYS,
  codexLimitBucketKey,
  isCodexBucketStale,
} from '@cindy/maker-shared/codex-usage-buckets';

import { createLogger } from './logger';
import { tapWindowBroadcast } from './device-link/broadcast-tap.js';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent, type DataOwnerBroadcastScope } from './device-link/broadcast-tap.js';
import type { RegionalMoney } from '../shared/regionalMoney.js';

const log = createLogger('usageBroadcaster');

export const USAGE_TODAY_SPEND_CHANGED = 'usage:today-spend-changed';
export const USAGE_TODAY_TOKENS_CHANGED = 'usage:today-tokens-changed';
export const USAGE_CODEX_ACCOUNT_CHANGED = 'usage:codex-account-changed';
export const USAGE_CODEX_ACCOUNT_AUTH_STARTED = 'usage:codex-account-auth-started';
export const USAGE_CODEX_ACCOUNT_AUTH_READY = 'usage:codex-account-auth-ready';

export const USAGE_CLAUDE_SUBSCRIPTION_CHANGED = 'usage:claude-subscription-changed';
export const USAGE_XAI_SUBSCRIPTION_CHANGED = 'usage:xai-subscription-changed';

export interface TodaySpendPayload {
  day: string;
  money: RegionalMoney;
  costUsd?: number;
}

export interface AgentTodayUsage {
  day: string;
  money?: RegionalMoney;
  costUsd?: number;
  totalTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  cacheCreationTokens?: number;
}

export interface RateLimitWindow {
  usedPercent: number;
  windowMinutes?: number | null;
  resetsAt?: number | null;
}

export interface CreditsSnapshot {
  hasCredits: boolean;
  unlimited: boolean;
  balance?: string | null;
}

export interface RateLimitSnapshot {
  limitId?: string | null;
  limitName?: string | null;
  primary?: RateLimitWindow | null;
  secondary?: RateLimitWindow | null;
  credits?: CreditsSnapshot | null;
  planType?: string | null;
  rateLimitReachedType?: string | null;
  source?: 'openai-web' | 'codex-app-server' | string | null;
  updatedAt?: number | null;
  accountId?: string | null;
}

export async function recordTurnSpend(
  money: RegionalMoney,
  ts: number = Date.now(),
): Promise<void> {
  try {
    const result = await incrementDailySpend(money, ts);
    if (!mayRecordTurnUsage()) return;
    broadcastTodaySpend({
      day: result.day,
      money: result.money,
      ...(result.money.currency === 'USD'
        ? { costUsd: result.money.amount }
        : {}),
    });
  } catch (err) {
    log.warn(
      'recordTurnSpend failed:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

export async function readTodaySpend(): Promise<TodaySpendPayload> {
  await getGatewayModelPricing().catch(() => null);
  const money = await getTodaySpend();
  return {
    day: localDayKey(),
    money,
    ...(money.currency === 'USD' ? { costUsd: money.amount } : {}),
  };
}

export async function rebroadcastTodaySpend(ownerScope?: DataOwnerBroadcastScope): Promise<void> {
  try {
    const payload = await readTodaySpend();
    if (!mayRecordTurnUsage()) return;
    if (ownerScope && !isDataOwnerBroadcastScopeCurrent(ownerScope)) return;
    broadcastTodaySpend(payload);
  } catch (err) {
    log.warn(
      'rebroadcastTodaySpend failed:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

export async function recordModelTurnUsage(
  delta: DailyModelUsageDelta & {
    sessionId?: string;
    recordedAt?: number;
  },
  ts: number = delta.recordedAt ?? Date.now(),
): Promise<void> {
  const { sessionId, ...modelDelta } = delta;
  try {
    await incrementDailyModelUsage(modelDelta, ts);
  } catch (err) {
    log.warn(
      'recordModelTurnUsage failed:',
      err instanceof Error ? err.message : String(err),
    );
    return;
  }
  if (!sessionId || !mayRecordTurnUsage()) return;
  try {
    await incrementDailySessionUsage(sessionId, modelUsageTokenCount(modelDelta), ts);
  } catch (err) {
    log.warn(
      'record session turn usage failed:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

interface CodexTokenSnapshot {
  day: string;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  total: number;
}

let tokenOwnerLifetime: number | undefined;
let codexTodaySnapshot: CodexTokenSnapshot = blankCodexSnapshot();

function blankCodexSnapshot(): CodexTokenSnapshot {
  return {
    day: localDayKey(),
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0,
    total: 0,
  };
}

interface CodexTurnUsage {
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  cacheCreationTokens?: number;
}

export function recordCodexTurnUsage(usage: unknown): void {
  if (!usage || typeof usage !== 'object') return;
  const u = usage as CodexTurnUsage;

  const today = readCodexTodaySnapshot().day;

  const promptDelta = Number(u.promptTokens) || 0;
  const completionDelta = Number(u.completionTokens) || 0;
  const reasoningDelta = Number(u.reasoningTokens) || 0;
  const cachedDelta = Number(u.cachedTokens) || 0;
  const cacheCreationDelta = Number(u.cacheCreationTokens) || 0;

  codexTodaySnapshot = {
    day: today,
    promptTokens: codexTodaySnapshot.promptTokens + promptDelta,
    completionTokens: codexTodaySnapshot.completionTokens + completionDelta,
    reasoningTokens: codexTodaySnapshot.reasoningTokens + reasoningDelta,
    cachedTokens: codexTodaySnapshot.cachedTokens + cachedDelta,
    cacheCreationTokens: codexTodaySnapshot.cacheCreationTokens + cacheCreationDelta,
    total: codexTodaySnapshot.total + promptDelta + completionDelta + cachedDelta + cacheCreationDelta,
  };

  broadcastCodexTokens(codexTodaySnapshot);
}

export function rebroadcastCodexTodayUsage(): void {
  broadcastCodexTokens(readCodexTodaySnapshot());
}

function readCodexTodaySnapshot(): CodexTokenSnapshot {
  const today = localDayKey();
  const owner = getTokenOwnerLifetime();
  if (today !== codexTodaySnapshot.day || owner !== tokenOwnerLifetime) {
    tokenOwnerLifetime = owner;
    codexTodaySnapshot = blankCodexSnapshot();
  }
  return codexTodaySnapshot;
}

export async function readAgentTodayUsage(agentKind: AgentKind): Promise<AgentTodayUsage> {
  if (agentKind === 'claude-code') {
    const s = await readTodaySpend();
    return {
      day: s.day,
      money: s.money,
      ...(s.costUsd !== undefined ? { costUsd: s.costUsd } : {}),
    };
  }
  if (agentKind === 'codex') {
    const s = readCodexTodaySnapshot();
    return {
      day: s.day,
      totalTokens: s.total,
      promptTokens: s.promptTokens,
      completionTokens: s.completionTokens,
      reasoningTokens: s.reasoningTokens,
      cachedTokens: s.cachedTokens,
      cacheCreationTokens: s.cacheCreationTokens,
    };
  }
  return { day: localDayKey() };
}

type Observed<T> = T & { observedAtMs?: number | null };

export interface CodexUsageBucket extends RateLimitSnapshot {
  primary?: Observed<RateLimitWindow> | null;
  secondary?: Observed<RateLimitWindow> | null;
  credits?: Observed<CreditsSnapshot> | null;
}

export interface CodexAccountUsagePayload extends CodexUsageBucket {
  nativeAccountPool?: boolean;
  webSnapshot?: CodexUsageBucket | null;
  appServerBuckets?: Record<string, CodexUsageBucket> | null;
}

function currentAccountUsageOwner(): string | null {
  try {
    return getCurrentDbClientUserId();
  } catch {
    return null;
  }
}

function hasCodexSnapshotContent(snapshot: CodexUsageBucket | null | undefined): boolean {
  if (!snapshot) return false;
  return Boolean(
    snapshot.primary
    || snapshot.secondary
    || snapshot.limitId
    || snapshot.planType
    || snapshot.credits
    || snapshot.rateLimitReachedType,
  );
}

export function splitPersistedCodexAccountUsage(parsed: Record<string, unknown>): {
  appServerBuckets: Record<string, CodexUsageBucket>;
  latestBucketKey: string | null;
  web: CodexUsageBucket | null;
} {
  if ('webSnapshot' in parsed) {
    const { webSnapshot, appServerBuckets, ...rest } = parsed as CodexAccountUsagePayload;
    const buckets = isPlainRecord(appServerBuckets)
      ? sanitizeCodexBuckets(appServerBuckets)
      : {};
    const latestBucketKey = hasCodexSnapshotContent(rest) ? codexLimitBucketKey(rest) : null;
    if (latestBucketKey && !Object.prototype.hasOwnProperty.call(buckets, latestBucketKey)) {
      buckets[latestBucketKey] = rest as CodexUsageBucket;
    }
    return {
      appServerBuckets: buckets,
      latestBucketKey,
      web: isPlainRecord(webSnapshot) ? (webSnapshot as CodexUsageBucket) : null,
    };
  }
  const legacy = parsed as CodexUsageBucket;
  if (legacy.source === 'openai-web') {
    return { appServerBuckets: {}, latestBucketKey: null, web: legacy };
  }
  const hasContent = hasCodexSnapshotContent(legacy);
  return {
    appServerBuckets: hasContent ? { [codexLimitBucketKey(legacy)]: legacy } : {},
    latestBucketKey: hasContent ? codexLimitBucketKey(legacy) : null,
    web: null,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeCodexBuckets(raw: Record<string, unknown>): Record<string, CodexUsageBucket> {
  const out: Record<string, CodexUsageBucket> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (UNSAFE_BUCKET_KEYS.has(key)) continue;
    if (isPlainRecord(value)) out[key] = value as CodexUsageBucket;
  }
  return out;
}

function mergeCodexAccountUsageSnapshot(
  previous: CodexUsageBucket | null,
  incoming: CodexUsageBucket,
): CodexUsageBucket {
  if (!previous) return incoming;
  const keepPreviousWebFields =
    previous.source === 'openai-web'
    && incoming.source !== 'openai-web'
    && (isCodexZeroWindowFallback(incoming) || isCodexWindowlessFallback(incoming));
  const incomingHasPrimary = Object.prototype.hasOwnProperty.call(incoming, 'primary');
  const incomingHasSecondary = Object.prototype.hasOwnProperty.call(incoming, 'secondary');
  const keepPreviousWindows =
    keepPreviousWebFields
    || (
      hasCodexUsageWindow(previous)
      && isCodexWindowlessFallback(incoming)
      && (incomingHasPrimary === incomingHasSecondary)
    );
  const preserveMissingAppServerWindows =
    previous.source !== 'openai-web'
    && incoming.source !== 'openai-web'
    && !hasCodexRateLimitReached(incoming);

  const previousAt = previous.updatedAt;
  function retained<T extends RateLimitWindow | CreditsSnapshot>(reading: Observed<T> | null | undefined) {
    if (!reading || reading.observedAtMs !== undefined) return reading;
    return { ...reading, observedAtMs: previousAt && Number.isSafeInteger(previousAt) && previousAt > 0 ? previousAt : null };
  }

  const incomingCredits = incoming.credits;
  const previousCredits = retained(previous.credits) ?? null;
  let credits: Observed<CreditsSnapshot> | null;
  if (keepPreviousWebFields) {
    credits = previousCredits;
  } else if (incomingCredits) {
    const fallbackBalance = incomingCredits.hasCredits ? previousCredits?.balance : undefined;
    const retainedBalance = !incomingCredits.unlimited && incomingCredits.balance == null && fallbackBalance != null;
    credits = {
      ...incomingCredits,
      balance: incomingCredits.balance ?? fallbackBalance,
      ...(retainedBalance ? { observedAtMs: previousCredits?.observedAtMs } : {}),
    };
  } else {
    credits = previousCredits;
  }

  return {
    ...incoming,
    primary: keepPreviousWindows || (preserveMissingAppServerWindows && !incomingHasPrimary)
      ? retained(previous.primary)
      : incoming.primary,
    secondary: keepPreviousWindows || (preserveMissingAppServerWindows && !incomingHasSecondary)
      ? retained(previous.secondary)
      : incoming.secondary,
    planType: keepPreviousWebFields ? previous.planType : incoming.planType ?? previous.planType,
    credits,
    source: keepPreviousWebFields ? previous.source : incoming.source ?? 'codex-app-server',
    limitId: incoming.limitId ?? previous.limitId,
    limitName: incoming.limitName ?? previous.limitName,
    updatedAt: incoming.updatedAt ?? previous.updatedAt,
    accountId: incoming.accountId ?? previous.accountId,
  };
}

function hasCodexRateLimitReached(snapshot: RateLimitSnapshot): boolean {
  return typeof snapshot.rateLimitReachedType === 'string'
    && snapshot.rateLimitReachedType.length > 0;
}

function isCodexZeroWindowFallback(snapshot: RateLimitSnapshot): boolean {
  if (hasCodexRateLimitReached(snapshot)) return false;
  const windows = [snapshot.primary, snapshot.secondary].filter(
    (window): window is RateLimitWindow => Boolean(window),
  );
  if (windows.length === 0) return false;
  return windows.every((window) => window.usedPercent === 0);
}

function hasCodexUsageWindow(snapshot: RateLimitSnapshot): boolean {
  return Boolean(snapshot.primary || snapshot.secondary);
}

function isCodexWindowlessFallback(snapshot: RateLimitSnapshot): boolean {
  if (hasCodexRateLimitReached(snapshot)) return false;
  return !snapshot.primary && !snapshot.secondary;
}

const codexUsageStores = new Map<string, ReturnType<typeof createCodexUsageStore>>();
let codexUsageStoresOwner: string | null = null;
function codexUsageStore(providerId = 'openai') {
  const owner = currentAccountUsageOwner();
  if (owner !== codexUsageStoresOwner) {
    codexUsageStores.clear();
    codexUsageStoresOwner = owner;
  }
  const storageAccountId = providerId === 'openai' ? 'default' : readLegacyCodexAccountId(providerId) ?? providerId;
  const cacheKey = `${providerId}:${storageAccountId}`;
  let store = codexUsageStores.get(cacheKey);
  if (!store) {
    store = createCodexUsageStore(providerId);
    codexUsageStores.set(cacheKey, store);
  }
  return store;
}
export interface CodexAccountUsageWriter {
  fingerprint?: string;
  isCurrent(): boolean;
}
export function recordCodexAccountUsageSnapshot(snapshot: unknown, providerId?: string, writer?: CodexAccountUsageWriter): Promise<void> {
  return codexUsageStore(providerId).record(snapshot, writer);
}
export function clearCodexAccountUsageSnapshot(providerId?: string, isCurrent?: () => boolean): Promise<void> {
  return codexUsageStore(providerId).clear(isCurrent);
}
export function forgetCodexAccountUsageSnapshots(): void {
  codexUsageStores.clear();
}
export function readAttributedCodexAccountUsage(
  providerId?: string, view: 'quota' | 'public' = 'public',
): Promise<{ snapshot: CodexAccountUsagePayload; fingerprint: string | null } | null> {
  return codexUsageStore(providerId).readAttributed(view);
}
export function broadcastCodexAccountAuthReady(providerId: string): void {
  const payload = { providerId };
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(USAGE_CODEX_ACCOUNT_AUTH_READY, payload);
  }
}
export function broadcastCodexAccountAuthStarted(providerId: string): void {
  const payload = { providerId };
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(USAGE_CODEX_ACCOUNT_AUTH_STARTED, payload);
  }
}

function publicCodexBucket(bucket: CodexUsageBucket): RateLimitSnapshot {
  const result = { ...bucket };
  if (bucket.primary?.observedAtMs !== undefined) {
    result.primary = { ...bucket.primary };
    delete result.primary.observedAtMs;
  }
  if (bucket.secondary?.observedAtMs !== undefined) {
    result.secondary = { ...bucket.secondary };
    delete result.secondary.observedAtMs;
  }
  if (bucket.credits?.observedAtMs !== undefined) {
    result.credits = { ...bucket.credits };
    delete result.credits.observedAtMs;
  }
  return result;
}

export function readCodexAccountUsageSnapshot(providerId?: string): Promise<CodexAccountUsagePayload | null> {
  return codexUsageStore(providerId).read('public');
}

export function readCodexQuotaSnapshot(providerId?: string): Promise<CodexAccountUsagePayload | null> {
  return codexUsageStore(providerId).read('quota');
}

export function peekCodexAccountUsageSnapshot(providerId?: string): CodexAccountUsagePayload | null {
  return codexUsageStore(providerId).peek('public');
}

export function peekCodexQuotaSnapshot(providerId?: string): CodexAccountUsagePayload | null {
  return codexUsageStore(providerId).peek('quota');
}

function createCodexUsageStore(providerId: string) {
  const accountId = providerId === 'openai' ? 'default' : readLegacyCodexAccountId(providerId) ?? providerId;
  const legacyKey = providerId === 'openai' ? 'codex' : `codex:${providerId}`;
  const accountPresent = () => {
    if (providerId !== 'openai' && !readLegacyCodexAccountId(providerId)) return true;
    const pool = readPool('openai');
    return !pool || pool.accounts.some(account => account.id === accountId);
  };
  let generation = 0;
  let codexAccountUsageOwner: string | null = null;
  let codexAccountUsageHydrated = false;
  let codexAccountUsageLoadPromise: Promise<void> | null = null;
  let codexAppServerBuckets: Record<string, CodexUsageBucket> = {};
  let codexAppServerLatestBucketKey: string | null = null;
  let codexWebAccountUsageSnapshot: CodexUsageBucket | null = null;
  let codexAccountUsageFingerprint: string | null = null;

  function forgetCodexAccountUsageSlots(): void {
    codexAppServerBuckets = {};
    codexAppServerLatestBucketKey = null;
    codexWebAccountUsageSnapshot = null;
    codexAccountUsageFingerprint = null;
  }

  function pruneStaleCodexBuckets(nowMs: number): void {
    const next: Record<string, CodexUsageBucket> = {};
    for (const [key, bucket] of Object.entries(codexAppServerBuckets)) {
      if (key !== codexAppServerLatestBucketKey && isCodexBucketStale(bucket, nowMs)) continue;
      next[key] = bucket;
    }
    codexAppServerBuckets = next;
  }

  function resetCodexAccountUsageCacheIfOwnerChanged(): void {
    const owner = currentAccountUsageOwner();
    if (owner === codexAccountUsageOwner) return;
    codexAccountUsageOwner = owner;
    generation += 1;
    codexAccountUsageLoadPromise = null;
    codexAccountUsageHydrated = false;
    forgetCodexAccountUsageSlots();
  }

  function buildCodexAccountUsagePayload(view: 'quota' | 'public'): CodexAccountUsagePayload | null {
    const web = codexWebAccountUsageSnapshot && view === 'public'
      ? publicCodexBucket(codexWebAccountUsageSnapshot) : codexWebAccountUsageSnapshot;
    const buckets = view === 'public'
      ? Object.fromEntries(Object.entries(codexAppServerBuckets).map(([key, bucket]) => [key, publicCodexBucket(bucket)]))
      : codexAppServerBuckets;
    const key = codexAppServerLatestBucketKey ?? Object.keys(buckets).at(-1);
    const app = key === undefined ? null : buckets[key];
    if (!app && !web) return null;
    if (!app && web) {
      return { accountId: web.accountId, updatedAt: web.updatedAt, webSnapshot: web };
    }
    return {
      ...app,
      webSnapshot: web ?? null,
      appServerBuckets: buckets,
    };
  }

  async function ensureCodexAccountUsageLoaded(): Promise<void> {
    resetCodexAccountUsageCacheIfOwnerChanged();
    if (codexAccountUsageHydrated) return;
    if (!codexAccountUsageLoadPromise) {
      const startedGeneration = generation;
      const startedOwner = codexAccountUsageOwner;
      codexAccountUsageLoadPromise = (async () => {
        try {
          if (!codexAccountUsageOwner) return;
          const parsed = await readStoredAccountUsage('openai', accountId, [legacyKey]);
          if (startedGeneration !== generation || startedOwner !== currentAccountUsageOwner()) return;
          codexAccountUsageHydrated = true;
          if (!parsed) return;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const { accountFingerprint, ...persisted } = parsed as Record<string, unknown>;
            const persistedFingerprint = typeof accountFingerprint === 'string' ? accountFingerprint : null;
            if (codexAccountUsageFingerprint !== null && codexAccountUsageFingerprint !== persistedFingerprint) return;
            if (Object.keys(codexAppServerBuckets).length === 0 && !codexWebAccountUsageSnapshot) {
              codexAccountUsageFingerprint = persistedFingerprint;
            }
            const slots = splitPersistedCodexAccountUsage(persisted);
            const persistedBuckets = slots.appServerBuckets;
            const mergedBuckets: Record<string, CodexUsageBucket> = { ...persistedBuckets };
            for (const [key, pending] of Object.entries(codexAppServerBuckets)) {
              mergedBuckets[key] = mergeCodexAccountUsageSnapshot(persistedBuckets[key] ?? null, pending);
            }
            codexAppServerBuckets = mergedBuckets;
            codexAppServerLatestBucketKey = codexAppServerLatestBucketKey ?? slots.latestBucketKey;
            codexWebAccountUsageSnapshot = codexWebAccountUsageSnapshot
              ? mergeCodexAccountUsageSnapshot(slots.web, codexWebAccountUsageSnapshot)
              : slots.web;
          }
        } catch (err) {
          log.warn(
            'readCodexAccountUsageSnapshot failed:',
            err instanceof Error ? err.message : String(err),
          );
        }
      })();
    }
    try {
      await codexAccountUsageLoadPromise;
    } finally {
      codexAccountUsageLoadPromise = null;
    }
  }

  async function recordCodexAccountUsageSnapshot(snapshot: unknown, writer?: CodexAccountUsageWriter): Promise<void> {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return;

    resetCodexAccountUsageCacheIfOwnerChanged();
    const startedGeneration = generation;
    const owner = codexAccountUsageOwner;
    await ensureCodexAccountUsageLoaded();
    if (startedGeneration !== generation || owner !== currentAccountUsageOwner() || !accountPresent()) return;
    if (writer && !writer.isCurrent()) return;
    if (writer && (!writer.fingerprint || writer.fingerprint !== codexAccountUsageFingerprint)) forgetCodexAccountUsageSlots();
    codexAccountUsageFingerprint = writer?.fingerprint ?? null;
    const incoming = snapshot as CodexUsageBucket;
    if (incoming.source === 'openai-web') {
      codexWebAccountUsageSnapshot = mergeCodexAccountUsageSnapshot(
        codexWebAccountUsageSnapshot,
        incoming,
      );
    } else {
      const bucketKey = incoming.limitId
        ? codexLimitBucketKey(incoming)
        : codexAppServerLatestBucketKey ?? codexLimitBucketKey(incoming);
      codexAppServerBuckets = {
        ...codexAppServerBuckets,
        [bucketKey]: mergeCodexAccountUsageSnapshot(
          codexAppServerBuckets[bucketKey] ?? null,
          incoming,
        ),
      };
      codexAppServerLatestBucketKey = bucketKey;
      pruneStaleCodexBuckets(Date.now());
    }
    const quotaSnapshot = buildCodexAccountUsagePayload('quota');
    const payload = buildCodexAccountUsagePayload('public');
    broadcastCodexAccountUsage(payload, providerId);

    if (!codexAccountUsageHydrated) {
      log.warn('skip persisting codex account usage snapshot: hydration unavailable');
      return;
    }

    try {
      await writeStoredAccountUsage('openai', accountId, quotaSnapshot && writer?.fingerprint ? { ...quotaSnapshot, accountFingerprint: writer.fingerprint } : quotaSnapshot,
        () => startedGeneration === generation && owner === currentAccountUsageOwner() && accountPresent() && (!writer || writer.isCurrent()));
    } catch (err) {
      log.warn(
        'recordCodexAccountUsageSnapshot failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  async function clearCodexAccountUsageSnapshot(isCurrent?: () => boolean): Promise<void> {
    resetCodexAccountUsageCacheIfOwnerChanged();
    generation += 1;
    codexAccountUsageLoadPromise = null;
    codexAccountUsageHydrated = true;
    forgetCodexAccountUsageSlots();
    broadcastCodexAccountUsage(null, providerId);

    try {
      await writeStoredAccountUsage('openai', accountId, null, isCurrent);
    } catch (err) {
      log.warn(
        'clearCodexAccountUsageSnapshot failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  async function readAttributedCodexAccountUsage(view: 'quota' | 'public'): Promise<{ snapshot: CodexAccountUsagePayload; fingerprint: string | null } | null> {
    resetCodexAccountUsageCacheIfOwnerChanged();
    const owner = codexAccountUsageOwner;
    const startedGeneration = generation;
    await ensureCodexAccountUsageLoaded();
    if (owner !== currentAccountUsageOwner() || startedGeneration !== generation || !accountPresent()) return null;
    const snapshot = buildCodexAccountUsagePayload(view);
    return snapshot && { snapshot, fingerprint: codexAccountUsageFingerprint };
  }

  async function readCodexAccountUsageSnapshot(view: 'quota' | 'public'): Promise<CodexAccountUsagePayload | null> {
    return (await readAttributedCodexAccountUsage(view))?.snapshot ?? null;
  }

  function peekCodexAccountUsageSnapshot(view: 'quota' | 'public'): CodexAccountUsagePayload | null {
    if (codexAccountUsageOwner !== currentAccountUsageOwner() || !accountPresent()) return null;
    return buildCodexAccountUsagePayload(view);
  }

  return { record: recordCodexAccountUsageSnapshot, clear: clearCodexAccountUsageSnapshot, read: readCodexAccountUsageSnapshot,
    readAttributed: readAttributedCodexAccountUsage, peek: peekCodexAccountUsageSnapshot };
}

export type { XaiRateLimitSnapshot } from '../shared/xaiRateLimit';

export const { recordXaiRateLimitSnapshot, clearXaiRateLimitSnapshot } = createXaiRateLimitPublisher((channel, payload) => {
  for (const win of BrowserWindow.getAllWindows()) {
    if (isTrustedAppRendererWindow(win)) win.webContents.send(channel, payload);
  }
  tapWindowBroadcast(channel, payload);
});

let claudeSubscriptionUsageOwnerInitialized = false;
let claudeSubscriptionUsageOwner: string | null = null;
let claudeSubscriptionUsageHydrated = false;
let claudeSubscriptionUsageSnapshot: ClaudeSubscriptionUsageSnapshot | null = null;
let claudeSubscriptionUsageLoadPromise: Promise<void> | null = null;
let claudeSubscriptionUsageGeneration = 0;

function resetClaudeSubscriptionUsageCacheIfOwnerChanged(): void {
  const owner = currentAccountUsageOwner();
  if (claudeSubscriptionUsageOwnerInitialized && owner === claudeSubscriptionUsageOwner) return;
  const isFirstInit = !claudeSubscriptionUsageOwnerInitialized;
  claudeSubscriptionUsageOwnerInitialized = true;
  claudeSubscriptionUsageOwner = owner;
  if (isFirstInit) return;
  claudeSubscriptionUsageHydrated = false;
  claudeSubscriptionUsageSnapshot = null;
  claudeSubscriptionUsageGeneration += 1;
}

async function ensureClaudeSubscriptionUsageLoaded(): Promise<void> {
  resetClaudeSubscriptionUsageCacheIfOwnerChanged();
  if (claudeSubscriptionUsageHydrated) return;
  if (!claudeSubscriptionUsageLoadPromise) {
    const generation = claudeSubscriptionUsageGeneration;
    claudeSubscriptionUsageLoadPromise = (async () => {
      try {
        if (!claudeSubscriptionUsageOwner) return;
        const parsed = await readStoredAccountUsage('anthropic', 'default', ['claude-code']);
        if (generation !== claudeSubscriptionUsageGeneration) return;
        claudeSubscriptionUsageHydrated = true;
        if (!parsed) return;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const persisted = parsed as ClaudeSubscriptionUsageSnapshot;
          claudeSubscriptionUsageSnapshot = claudeSubscriptionUsageSnapshot
            ? mergeClaudeSubscriptionUsageSnapshot(persisted, claudeSubscriptionUsageSnapshot)
            : persisted;
        }
      } catch (err) {
        log.warn(
          'readClaudeSubscriptionUsageSnapshot failed:',
          err instanceof Error ? err.message : String(err),
        );
      }
    })();
  }
  try {
    await claudeSubscriptionUsageLoadPromise;
  } finally {
    claudeSubscriptionUsageLoadPromise = null;
  }
}

export async function recordClaudeSubscriptionUsageSnapshot(snapshot: unknown): Promise<void> {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return;
  resetClaudeSubscriptionUsageCacheIfOwnerChanged();

  const generation = claudeSubscriptionUsageGeneration;
  await ensureClaudeSubscriptionUsageLoaded();
  if (generation !== claudeSubscriptionUsageGeneration || !legacyClaudeAccountPresent()) return;

  const next = mergeClaudeSubscriptionUsageSnapshot(
    claudeSubscriptionUsageSnapshot,
    snapshot as ClaudeSubscriptionUsageSnapshot,
  );
  claudeSubscriptionUsageSnapshot = next;
  broadcastClaudeSubscriptionUsage(next);

  if (!claudeSubscriptionUsageHydrated) {
    log.warn('skip persisting claude subscription usage snapshot: hydration unavailable');
    return;
  }

  try {
    await writeStoredAccountUsage('anthropic', 'default', next,
      () => generation === claudeSubscriptionUsageGeneration && legacyClaudeAccountPresent());
  } catch (err) {
    log.warn(
      'recordClaudeSubscriptionUsageSnapshot failed:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

export async function clearClaudeSubscriptionUsageSnapshot(): Promise<void> {
  resetClaudeSubscriptionUsageCacheIfOwnerChanged();
  claudeSubscriptionUsageHydrated = true;
  claudeSubscriptionUsageSnapshot = null;
  claudeSubscriptionUsageGeneration += 1;
  broadcastClaudeSubscriptionUsage(null);

  try {
    await writeStoredAccountUsage('anthropic', 'default', null);
  } catch (err) {
    log.warn(
      'clearClaudeSubscriptionUsageSnapshot failed:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

export async function readClaudeSubscriptionUsageSnapshot(): Promise<ClaudeSubscriptionUsageSnapshot | null> {
  await ensureClaudeSubscriptionUsageLoaded();
  return legacyClaudeAccountPresent() ? claudeSubscriptionUsageSnapshot : null;
}

export function peekClaudeSubscriptionUsageSnapshot(): ClaudeSubscriptionUsageSnapshot | null {
  resetClaudeSubscriptionUsageCacheIfOwnerChanged();
  return legacyClaudeAccountPresent() ? claudeSubscriptionUsageSnapshot : null;
}

function legacyClaudeAccountPresent(): boolean {
  const pool = readPool('anthropic');
  return !pool || pool.accounts.some(account => account.id === 'default');
}

const XAI_SUBSCRIPTION_USAGE_KIND = 'xai';

let xaiSubscriptionUsageOwnerInitialized = false;
let xaiSubscriptionUsageOwner: string | null = null;
let xaiSubscriptionUsageHydrated = false;
let xaiSubscriptionUsageSnapshot: XaiSubscriptionUsageSnapshot | null = null;
let xaiSubscriptionUsageLoadPromise: Promise<void> | null = null;
let xaiSubscriptionUsageGeneration = 0;
let xaiSubscriptionUsageServable = false;

function resetXaiSubscriptionUsageCacheIfOwnerChanged(): void {
  const owner = currentAccountUsageOwner();
  if (xaiSubscriptionUsageOwnerInitialized && owner === xaiSubscriptionUsageOwner) return;
  const isFirstInit = !xaiSubscriptionUsageOwnerInitialized;
  xaiSubscriptionUsageOwnerInitialized = true;
  xaiSubscriptionUsageOwner = owner;
  if (isFirstInit) return;
  xaiSubscriptionUsageHydrated = false;
  xaiSubscriptionUsageSnapshot = null;
  xaiSubscriptionUsageServable = false;
  xaiSubscriptionUsageGeneration += 1;
}

async function ensureXaiSubscriptionUsageLoaded(): Promise<void> {
  resetXaiSubscriptionUsageCacheIfOwnerChanged();
  if (xaiSubscriptionUsageHydrated) return;
  if (!xaiSubscriptionUsageLoadPromise) {
    const generation = xaiSubscriptionUsageGeneration;
    xaiSubscriptionUsageLoadPromise = (async () => {
      try {
        if (!xaiSubscriptionUsageOwner) return;
        const row = await getDbClient().queryOne<{ snapshot?: string | null }>(
          'SELECT snapshot FROM account_usage_snapshots WHERE agent_kind = ?',
          [XAI_SUBSCRIPTION_USAGE_KIND],
        );
        if (generation !== xaiSubscriptionUsageGeneration) return;
        xaiSubscriptionUsageHydrated = true;
        if (!row?.snapshot) return;
        const parsed = JSON.parse(row.snapshot);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const persisted = parsed as XaiSubscriptionUsageSnapshot;
          if (!xaiSubscriptionUsageSnapshot) {
            xaiSubscriptionUsageSnapshot = persisted;
          } else {
            const memoryAt = xaiSubscriptionUsageSnapshot.updatedAt ?? 0;
            const diskAt = persisted.updatedAt ?? 0;
            if (diskAt > memoryAt) xaiSubscriptionUsageSnapshot = persisted;
          }
        }
      } catch (err) {
        log.warn(
          'readXaiSubscriptionUsageSnapshot failed:',
          err instanceof Error ? err.message : String(err),
        );
      }
    })();
  }
  try {
    await xaiSubscriptionUsageLoadPromise;
  } finally {
    xaiSubscriptionUsageLoadPromise = null;
  }
}

export async function recordXaiSubscriptionUsageSnapshot(snapshot: unknown): Promise<void> {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return;

  const generation = xaiSubscriptionUsageGeneration;
  await ensureXaiSubscriptionUsageLoaded();
  if (generation !== xaiSubscriptionUsageGeneration) return;

  const incoming = snapshot as XaiSubscriptionUsageSnapshot;
  const current = xaiSubscriptionUsageSnapshot;
  if (!xaiSubscriptionUsageServable || !current) {
    xaiSubscriptionUsageSnapshot = incoming;
  } else if (
    current.accountFingerprint
    && incoming.accountFingerprint
    && current.accountFingerprint !== incoming.accountFingerprint
  ) {
    xaiSubscriptionUsageSnapshot = incoming;
  } else {
    xaiSubscriptionUsageSnapshot = {
      planLabel: incoming.planLabel ?? current.planLabel ?? null,
      creditUsagePercent: incoming.creditUsagePercent ?? current.creditUsagePercent ?? null,
      resetsAt: incoming.resetsAt ?? current.resetsAt ?? null,
      productUsage: incoming.productUsage ?? current.productUsage ?? [],
      prepaidBalance: incoming.prepaidBalance ?? null,
      source: incoming.source ?? current.source ?? null,
      updatedAt: incoming.updatedAt ?? current.updatedAt ?? null,
      accountFingerprint: incoming.accountFingerprint ?? current.accountFingerprint ?? null,
    };
  }
  const next = xaiSubscriptionUsageSnapshot;
  xaiSubscriptionUsageServable = true;
  broadcastXaiSubscriptionUsage(next);

  if (!xaiSubscriptionUsageHydrated) {
    log.warn('skip persisting xai subscription usage snapshot: hydration unavailable');
    return;
  }

  try {
    await getDbClient().exec(
      `INSERT INTO account_usage_snapshots (agent_kind, snapshot, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(agent_kind) DO UPDATE SET
         snapshot = excluded.snapshot,
         updated_at = excluded.updated_at`,
      [XAI_SUBSCRIPTION_USAGE_KIND, JSON.stringify(next), Date.now()],
    );
    if (generation !== xaiSubscriptionUsageGeneration) {
      await getDbClient().exec(
        'DELETE FROM account_usage_snapshots WHERE agent_kind = ?',
        [XAI_SUBSCRIPTION_USAGE_KIND],
      );
    }
  } catch (err) {
    log.warn(
      'recordXaiSubscriptionUsageSnapshot failed:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

export async function clearXaiSubscriptionUsageSnapshot(): Promise<void> {
  resetXaiSubscriptionUsageCacheIfOwnerChanged();
  xaiSubscriptionUsageHydrated = true;
  xaiSubscriptionUsageSnapshot = null;
  xaiSubscriptionUsageServable = false;
  xaiSubscriptionUsageGeneration += 1;
  broadcastXaiSubscriptionUsage(null);

  try {
    await getDbClient().exec(
      'DELETE FROM account_usage_snapshots WHERE agent_kind = ?',
      [XAI_SUBSCRIPTION_USAGE_KIND],
    );
  } catch (err) {
    log.warn(
      'clearXaiSubscriptionUsageSnapshot failed:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

export async function readXaiSubscriptionUsageSnapshot(): Promise<XaiSubscriptionUsageSnapshot | null> {
  await ensureXaiSubscriptionUsageLoaded();
  return xaiSubscriptionUsageServable ? xaiSubscriptionUsageSnapshot : null;
}

export type UsageChangeKind = 'spend' | 'tokens' | 'codex' | 'claude' | 'xai' | 'subscription';

const usageChangeObservers = new Set<(kind: UsageChangeKind) => void>();

export function observeUsageChanges(listener: (kind: UsageChangeKind) => void): () => void {
  usageChangeObservers.add(listener);
  return () => usageChangeObservers.delete(listener);
}

function notifyUsageObservers(kind: UsageChangeKind): void {
  for (const listener of usageChangeObservers) {
    try {
      listener(kind);
    } catch (err) {
      log.warn('usage change observer failed:', err instanceof Error ? err.message : String(err));
    }
  }
}

function broadcastTodaySpend(payload: TodaySpendPayload): void {
  notifyUsageObservers('spend');
  const stamp = turnUsageAdmission.getStore() ? captureDataOwnerBroadcastScope().ownerStamp : undefined;
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      if (stamp) win.webContents.send(USAGE_TODAY_SPEND_CHANGED, payload, stamp);
      else win.webContents.send(USAGE_TODAY_SPEND_CHANGED, payload);
    }
  }
}

function broadcastCodexTokens(payload: CodexTokenSnapshot): void {
  notifyUsageObservers('tokens');
  const stamp = turnUsageAdmission.getStore() ? captureDataOwnerBroadcastScope().ownerStamp : undefined;
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      if (stamp) win.webContents.send(USAGE_TODAY_TOKENS_CHANGED, payload, stamp);
      else win.webContents.send(USAGE_TODAY_TOKENS_CHANGED, payload);
    }
  }
}

function broadcastCodexAccountUsage(payload: RateLimitSnapshot | null, providerId = 'openai'): void {
  notifyUsageObservers('codex');
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      if (providerId === 'openai') win.webContents.send(USAGE_CODEX_ACCOUNT_CHANGED, payload);
      else win.webContents.send('usage:codex-provider-account-changed', { providerId, snapshot: payload });
    }
  }
  if (providerId === 'openai') tapWindowBroadcast(USAGE_CODEX_ACCOUNT_CHANGED, payload);
  else tapWindowBroadcast('usage:codex-provider-account-changed', { providerId, snapshot: payload });
}

function broadcastClaudeSubscriptionUsage(payload: ClaudeSubscriptionUsageSnapshot | null): void {
  notifyUsageObservers('claude');
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(USAGE_CLAUDE_SUBSCRIPTION_CHANGED, payload);
    }
  }
  tapWindowBroadcast(USAGE_CLAUDE_SUBSCRIPTION_CHANGED, payload);
}

export function broadcastSubscriptionAccountUsage(providerId: string, snapshot: ClaudeSubscriptionUsageSnapshot | XaiSubscriptionUsageSnapshot | null): void {
  notifyUsageObservers('subscription');
  for (const win of BrowserWindow.getAllWindows()) {
    if (!isTrustedAppRendererWindow(win)) continue;
    win.webContents.send('usage:subscription-provider-account-changed', { providerId, snapshot });
  }
  tapWindowBroadcast('usage:subscription-provider-account-changed', { providerId, snapshot });
}

function broadcastXaiSubscriptionUsage(payload: XaiSubscriptionUsageSnapshot | null): void {
  notifyUsageObservers('xai');
  for (const win of BrowserWindow.getAllWindows()) {
    if (!isTrustedAppRendererWindow(win)) continue;
    win.webContents.send(USAGE_XAI_SUBSCRIPTION_CHANGED, payload);
  }
  tapWindowBroadcast(USAGE_XAI_SUBSCRIPTION_CHANGED, payload);
}
