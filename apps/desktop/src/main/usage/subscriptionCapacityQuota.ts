import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { GhostHarnessUsage } from '@cindy/plugin-protocol';
import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import { hasResolvedPluginWindowModels } from '@cindy/maker-shared/mixed-balance';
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
  CAPACITY_WEEKLY_POOL_KEY,
  capacityGroupPoolKey,
  capacityIsPerQuotaGroup,
  capacityPoolKeyForWindow,
  capacityShortPoolKey,
  compactCapacityPoolLabel,
  computeCapacityEstimate,
  createWarmingCapacityEstimate,
  selectCodexCapacityWindow,
  type SubscriptionCapacityEstimate,
  type CodexCapacitySource,
  type GoogleCapacityPlan,
} from '@cindy/maker-shared/subscription-capacity';
import {
  isXaiWeeklyUsageCurrent,
  type ClaudeSubscriptionUsageSnapshot,
  type XaiSubscriptionUsageSnapshot,
} from '@cindy/maker-shared/subscription-usage';

import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { CHATGPT_MODEL_PREFIX, isExclusiveXaiModelId, isSubscriptionDirectRoute, XAI_MODEL_PREFIX } from '../../shared/subscriptionModels.js';
import { isClaudeSubscriptionProviderId, isXaiSubscriptionProviderId } from '../maker-host/subscription-account-kind.js';
import type { MenubarSubscriptionInput } from '../menubar/snapshot.js';
import { parsePluginEngineProviderId, type PluginEngineProviderRef } from '../plugin-engine-accounts/ids.js';
import { readPluginEngineBinding, readPluginEnginePool } from '../plugin-engine-accounts/store.js';
import { resolveSubscriptionPoolProvider, type SubscriptionPoolProviderRef } from '../subscription-accounts/placement.js';
import { readAccountBinding } from '../subscription-accounts/store.js';
import { SubscriptionCapacityStore } from './subscriptionCapacityStore.js';

const WEEK_MINUTES = 10_080;
const FIVE_HOUR_MINUTES = 300;

export interface LiveCapacityWindow {
  quotaSource?: CodexCapacitySource;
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

const CAPACITY_TURN_IN_FLIGHT_TTL_MS = 4 * 60 * 60_000;
const CAPACITY_TURN_SETTLE_MS = 2 * 60_000;

interface InFlightCapacityTurn {
  family: string;
  providerId: string | null;
  model: string | null;
  agentKind: string | null;
  startedAtMs: number;
  generation: number;
  pendingBookings: number;
  bookedThroughMs?: number;
  bookingSpanStartMs?: number;
  finalReceived: boolean;
  settleByMs?: number;
  settledScope?: string | null;
}

interface CapacitySessionTurns {
  current?: InFlightCapacityTurn;
  held: Set<InFlightCapacityTurn>;
}

let inFlightTurnsOwner = '';
let inFlightTurnTrackerId = randomUUID();
const inFlightTurnBySession = new Map<string, CapacitySessionTurns>();

function capacityTurnFamily(
  providerId: string | null | undefined,
  model: string | null | undefined,
  agentKind: string | null | undefined,
): string | null {
  const id = providerId?.trim();
  if (agentKind === 'acp' && !(id && parsePluginEngineProviderId(id))) return null;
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
  if (model?.startsWith(CHATGPT_MODEL_PREFIX)) return 'codex';
  if (model?.startsWith(XAI_MODEL_PREFIX) || isExclusiveXaiModelId(model)) return 'xai';
  if (agentKind === 'claude-code') return 'claude';
  if (agentKind === 'codex') return 'codex';
  return null;
}

function inFlightTurnAccountScope(sessionId: string, turn: InFlightCapacityTurn): string | null | undefined {
  const model = turn.model ?? '';
  try {
    const account = resolveCapacityTurnAccount({
      sessionId,
      agentKind: turn.agentKind,
      providerId: turn.providerId,
      model,
      billingRoute: 'subscription',
    });
    return account === undefined ? undefined : account?.accountScopeKey ?? null;
  } catch {
    return null;
  }
}

function currentInFlightTurns(nowMs = Date.now()): Map<string, CapacitySessionTurns> | null {
  let owner: string;
  try {
    owner = activeOwnerScopeKey();
  } catch {
    return null;
  }
  if (owner !== inFlightTurnsOwner) {
    inFlightTurnsOwner = owner;
    inFlightTurnTrackerId = randomUUID();
    inFlightTurnBySession.clear();
  }
  for (const [sessionId, turns] of inFlightTurnBySession) {
    for (const turn of turns.held) {
      if (nowMs - turn.startedAtMs > CAPACITY_TURN_IN_FLIGHT_TTL_MS
        || (turn.settleByMs !== undefined && nowMs > turn.settleByMs && turn.pendingBookings <= 0)) {
        removeCapacityTurn(turns, turn);
      }
    }
    if (!turns.held.size) inFlightTurnBySession.delete(sessionId);
  }
  return inFlightTurnBySession;
}

export function markLocalCapacityTurnInFlight(
  sessionId: string | null | undefined,
  providerId: string | null | undefined,
  model?: string | null,
  agentKind?: string | null,
  isUserProviderRoute = false,
  generation?: number,
): void {
  if (!sessionId || generation === undefined) return;
  const sessions = currentInFlightTurns();
  if (!sessions) return;
  const turns: CapacitySessionTurns = sessions.get(sessionId) ?? { held: new Set() };
  const previous = turns.current;
  if (previous) {
    if (generation <= previous.generation) {
      if (generation === previous.generation && !previous.finalReceived) {
        previous.settleByMs = undefined;
        previous.settledScope = undefined;
      }
      return;
    }
    boundCapacityTurnSettlement(sessionId, previous);
    turns.current = undefined;
  }
  const id = providerId?.trim() || null;
  const modelId = model?.trim() || null;
  const bookingProvider = agentKind === 'claude-code'
    ? !isUserProviderRoute && !(id && parsePluginEngineProviderId(id)) && isSubscriptionDirectRoute(modelId)
      ? null
      : id ?? 'anthropic'
    : id;
  const family = capacityTurnFamily(bookingProvider, modelId, agentKind);
  if (!family) return;
  const turn: InFlightCapacityTurn = {
    family,
    providerId: bookingProvider,
    model: modelId,
    agentKind: agentKind ?? null,
    startedAtMs: Date.now(),
    generation,
    pendingBookings: 0,
    finalReceived: false,
  };
  turns.current = turn;
  turns.held.add(turn);
  sessions.set(sessionId, turns);
}

function capacityTurnForEvent(turns: CapacitySessionTurns | undefined, generation?: number): InFlightCapacityTurn | undefined {
  if (generation === undefined || !turns) return;
  if (turns.current?.generation === generation) return turns.current;
  for (const turn of turns.held) {
    if (turn.generation === generation) return turn;
  }
}

function removeCapacityTurn(turns: CapacitySessionTurns, turn: InFlightCapacityTurn): void {
  turns.held.delete(turn);
  if (turns.current === turn) turns.current = undefined;
}

function boundCapacityTurnSettlement(sessionId: string, turn: InFlightCapacityTurn): void {
  if (turn.settleByMs !== undefined) return;
  turn.settledScope = inFlightTurnAccountScope(sessionId, turn);
  turn.settleByMs = Date.now() + CAPACITY_TURN_SETTLE_MS;
}

export function settleLocalCapacityTurn(sessionId: string, generation?: number): void {
  if (generation === undefined) return;
  const turn = capacityTurnForEvent(currentInFlightTurns()?.get(sessionId), generation);
  if (turn) boundCapacityTurnSettlement(sessionId, turn);
}

export const capacityBookingSpan = new AsyncLocalStorage<{ sessionId: string; startMs: number }>();

export function beginLocalCapacityBooking(sessionId: string, final: boolean, generation?: number) {
  if (generation === undefined) return;
  const turns = currentInFlightTurns()?.get(sessionId);
  const turn = capacityTurnForEvent(turns, generation);
  if (!turns || !turn) return;
  const startMs = turn.bookedThroughMs ?? turn.startedAtMs;
  if (turn.pendingBookings === 0) turn.bookingSpanStartMs = startMs;
  turn.bookedThroughMs = Date.now();
  turn.pendingBookings += 1;
  turn.finalReceived ||= final;
  const finish = () => {
    if (currentInFlightTurns()?.get(sessionId) !== turns || !turns.held.has(turn)) return;
    turn.pendingBookings -= 1;
    if (!turn.pendingBookings && turn.finalReceived) removeCapacityTurn(turns, turn);
  };
  return Object.assign(finish, { span: { sessionId, startMs } });
}

export function clearLocalCapacityTurnInFlight(sessionId: string | null | undefined): void {
  if (!sessionId) return;
  currentInFlightTurns()?.delete(sessionId);
}

function capacityTurnUnbookedSinceMs(turn: InFlightCapacityTurn): number {
  return turn.pendingBookings > 0 && turn.bookingSpanStartMs !== undefined
    ? turn.bookingSpanStartMs
    : turn.bookedThroughMs ?? turn.startedAtMs;
}

export function localCapacityBookingSpanStartMs(sessionId: string): number | undefined {
  const span = capacityBookingSpan.getStore();
  if (span?.sessionId === sessionId) return span.startMs;
  let spanStartMs: number | undefined;
  for (const turn of currentInFlightTurns()?.get(sessionId)?.held ?? []) {
    if (turn.pendingBookings <= 0 || turn.bookingSpanStartMs === undefined) continue;
    spanStartMs = spanStartMs === undefined ? turn.bookingSpanStartMs : Math.min(spanStartMs, turn.bookingSpanStartMs);
  }
  return spanStartMs;
}

function localCapacityTurnsUnbookedSinceMs(family: string | null, accountScopeKey: string): number | null {
  if (!family) return null;
  const turns = currentInFlightTurns();
  if (!turns) return null;
  let unbookedSinceMs: number | null = null;
  for (const [sessionId, sessionTurns] of turns) {
    for (const turn of sessionTurns.held) {
      if (turn.family !== family) continue;
      const scope = turn.settledScope !== undefined ? turn.settledScope : inFlightTurnAccountScope(sessionId, turn);
      if (scope !== null && scope !== accountScopeKey) continue;
      const sinceMs = capacityTurnUnbookedSinceMs(turn);
      unbookedSinceMs = unbookedSinceMs === null ? sinceMs : Math.min(unbookedSinceMs, sinceMs);
    }
  }
  return unbookedSinceMs;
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

function isAntigravityPluginCapacityScope(scopeKey: string): boolean {
  if (!scopeKey.startsWith('plugin:')) return false;
  const rest = scopeKey.slice('plugin:'.length);
  const lastColon = rest.lastIndexOf(':');
  if (lastColon <= 0) return false;
  return isAntigravityProviderId(`acp-plugin:${rest.slice(0, lastColon)}`);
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
  const selected = selectPluginWindowsForModel(cached, { id: model }, nowMs, {
    strictModelMatch: true,
    includeExpired: false,
    ...(isAntigravityPluginCapacityScope(scopeKey) ? { knownMultiPool: true } : {}),
  });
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
  return binding?.accountId ?? poolRef.ownAccount ?? 'default';
}

export interface CapacityTurnRoute {
  sessionId: string | null | undefined;
  agentKind: string | null | undefined;
  providerId: string | null | undefined;
  model: string | null | undefined;
  billingRoute?: 'subscription' | 'provider-api' | 'cindy';
}

export type CapacityTurnAccount =
  | { family: 'plugin'; accountScopeKey: string; pluginProviderId: string }
  | { family: 'codex'; accountScopeKey: string; accountId: string; providerId: string; ownAccount: string }
  | { family: 'claude' | 'xai'; accountScopeKey: string };

export function resolveCapacityTurnAccount(route: CapacityTurnRoute): CapacityTurnAccount | null | undefined {
  const providerId = route.providerId?.trim() || null;
  const model = route.model?.trim() || '';
  const sessionId = route.sessionId?.trim() || null;
  const isProviderApi = route.billingRoute === 'provider-api';

  const pluginRef = providerId ? parsePluginEngineProviderId(providerId) : null;
  if (pluginRef) {
    if (isProviderApi) return undefined;
    const accountId = resolveLocalPluginAccountId(pluginRef, sessionId);
    return accountId
      ? {
          family: 'plugin',
          accountScopeKey: pluginCapacityAccountKey(pluginRef.engineKey, accountId),
          pluginProviderId: pluginRef.providerId,
        }
      : null;
  }
  if (route.agentKind === 'acp') return undefined;

  const poolRef = resolveSubscriptionPoolProvider(providerId);
  if (poolRef) {
    if (isProviderApi || poolRef.apiKey) return undefined;
    const accountId = resolveLocalSubscriptionAccountId(poolRef, sessionId);
    if (!accountId) return null;
    return poolRef.kind === 'openai'
      ? {
          family: 'codex',
          accountScopeKey: codexCapacityAccountKey(accountId),
          accountId,
          providerId: poolRef.providerId,
          ownAccount: poolRef.ownAccount ?? 'default',
        }
      : { family: 'claude', accountScopeKey: claudeCapacityAccountKey(accountId) };
  }

  const implicitSubscription = !providerId || providerId === 'xd';
  if ((implicitSubscription && model.startsWith(CHATGPT_MODEL_PREFIX)) || (route.agentKind === 'codex' && !providerId)) {
    if (isProviderApi) return undefined;
    const accountId = (sessionId ? readAccountBinding(`task:${sessionId}`, 'openai')?.accountId : undefined) ?? 'default';
    return {
      family: 'codex',
      accountScopeKey: codexCapacityAccountKey(accountId),
      accountId,
      providerId: 'openai',
      ownAccount: 'default',
    };
  }
  const xaiProviderId = providerId && isXaiSubscriptionProviderId(providerId) ? providerId : null;
  if (xaiProviderId || (
    implicitSubscription && route.billingRoute === 'subscription' &&
    (model.startsWith(XAI_MODEL_PREFIX) || isExclusiveXaiModelId(model))
  )) {
    return { family: 'xai', accountScopeKey: xaiCapacityAccountKey(xaiProviderId ?? 'xai') };
  }
  if (isClaudeSubscriptionProviderId(providerId)) {
    if (isProviderApi) return undefined;
    const accountId = (sessionId ? readAccountBinding(`task:${sessionId}`, 'anthropic')?.accountId : undefined) ?? 'default';
    return { family: 'claude', accountScopeKey: claudeCapacityAccountKey(accountId) };
  }
  return undefined;
}

export function clearClaudeAccountCapacity(
  accountId: string,
  store: SubscriptionCapacityStore = defaultStore,
  reason?: string,
): boolean {
  return !isAppSessionBoundaryPending() && store.clearAccount(claudeCapacityAccountKey(accountId), reason);
}

export function clearCodexAccountCapacity(
  accountId: string,
  store: SubscriptionCapacityStore = defaultStore,
  reason?: string,
): boolean {
  return !isAppSessionBoundaryPending() && store.clearAccount(codexCapacityAccountKey(accountId), reason);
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
  store.clearAccount(scopeKey, 'account-removed');
}

export function clearXaiAccountCapacity(
  providerId: string,
  store: SubscriptionCapacityStore = defaultStore,
): void {
  if (isAppSessionBoundaryPending()) return;
  if (store.clearAccount(xaiCapacityAccountKey(providerId), 'usage-snapshot-cleared')) store.flush();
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
  const genericWindow = selectCodexCapacityWindow(genericBucket, nowMs);
  const primaryBucket = genericWindow ? genericBucket : codex.webSnapshot;
  const chosen = genericWindow ?? selectCodexCapacityWindow(codex.webSnapshot, nowMs);
  if (!chosen) return [];
  const { poolKey, windowMinutes, usedPercent, resetsAtMs } = chosen;
  const quotaSource: CodexCapacitySource = !genericWindow || primaryBucket?.source === 'openai-web'
    ? 'openai-web' : 'codex-app-server';
  const out: LiveCapacityWindow[] = [{ poolKey, windowMinutes, usedPercent, resetsAtMs, percentPrecision: 'integer', quotaSource }];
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
        quotaSource,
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
  const hasResolvedModelScopes = hasResolvedPluginWindowModels(windows);
  return (windows ?? []).filter(
    (row) =>
      (!hasResolvedModelScopes || row.models?.length !== 0) &&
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

  const groupNames = raw.map((row) => parsePluginQuotaWindowLabel(row.label).groupName);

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

  if (capacityIsPerQuotaGroup(groupNames)) {
    const grouped = new Map<string, { label: string; rows: PluginQuotaWindow[] }>();
    raw.forEach((row, index) => {
      const groupName = groupNames[index]!;
      const poolKey = capacityGroupPoolKey(groupName);
      const entry = grouped.get(poolKey);
      if (entry) entry.rows.push(row);
      else grouped.set(poolKey, { label: compactCapacityPoolLabel(groupName), rows: [row] });
    });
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

function observeLiveWindows(
  accountScopeKey: string,
  windows: readonly LiveCapacityWindow[],
  atMs: number,
  store: SubscriptionCapacityStore = defaultStore,
  family: string | null = null,
  canWrite?: () => boolean,
): void {
  if (isAppSessionBoundaryPending() || windows.length === 0 || (canWrite && !canWrite())) return;
  currentInFlightTurns();
  const turnTrackerId = inFlightTurnTrackerId;
  const unbookedSinceMs = localCapacityTurnsUnbookedSinceMs(family, accountScopeKey);
  for (const w of windows) {
    store.observeQuota({
      accountScopeKey,
      poolKey: w.poolKey,
      ...(w.poolLabel ? { poolLabel: w.poolLabel } : {}),
      usedPercent: w.usedPercent,
      resetsAtMs: w.resetsAtMs,
      windowMinutes: w.windowMinutes,
      atMs,
      ...(w.quotaSource && { quotaSource: w.quotaSource }),
      ...(w.percentPrecision ? { percentPrecision: w.percentPrecision } : {}),
      localTurnTrackerId: turnTrackerId,
      ...(unbookedSinceMs !== null ? { localTurnInFlight: true, localTurnsUnbookedSinceMs: unbookedSinceMs } : {}),
    }, canWrite);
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

function codexCapacityProviderAccount(providerId: string): string | null {
  const ref = resolveSubscriptionPoolProvider(providerId);
  return ref ? resolveLocalSubscriptionAccountId(ref) : providerId === 'openai' ? 'default' : null;
}

export function reconcileCodexProviderCapacityAccount(providerId: string | undefined, accountId: string | null, cachedAccountId: string | null): boolean {
  if (isAppSessionBoundaryPending()) return false;
  const id = codexCapacityProviderAccount(providerId ?? 'openai');
  return !!id && defaultStore.reconcileCodexAccount(codexCapacityAccountKey(id), accountId, cachedAccountId);
}

export function codexProviderCapacityObservedAt(providerId: string | undefined, store: SubscriptionCapacityStore = defaultStore): number {
  const accountId = codexCapacityProviderAccount(providerId ?? 'openai');
  const records = accountId ? store.readPoolRecords(codexCapacityAccountKey(accountId)) : [];
  return Math.max(0, ...records.map(record => record.active?.lastObservedAtMs ?? 0));
}

export function clearCodexProviderCapacityQuota(
  providerId: string | null | undefined,
  store: SubscriptionCapacityStore = defaultStore,
): void {
  const effectiveProvider = providerId?.trim() || 'openai';
  const accountId = codexCapacityProviderAccount(effectiveProvider);
  if (accountId) clearCodexAccountCapacity(accountId, store, 'usage-snapshot-cleared');
}

export function reconcilePluginCapacityPlan(
  engineKey: string, accountId: string, email: string, label: string, atMs: number,
  canWrite?: () => boolean,
): GoogleCapacityPlan | undefined {
  if (!isAntigravityProviderId(`acp-plugin:${engineKey}`) || isAppSessionBoundaryPending()) return;
  const tier = /^(?:google\s+(?:ai\s+)?)?(pro|ultra)$/i.exec(label.trim())?.[1]?.toLowerCase();
  if (!tier) return;
  const scope = pluginCapacityAccountKey(engineKey, accountId);
  const previous = defaultStore.googlePlan(scope);
  if (canWrite && !canWrite()) return previous;
  const plan = defaultStore.reconcileGooglePlan(scope, email, tier, atMs, canWrite);
  if (previous && previous !== plan) {
    ensurePluginWindowsOwner();
    latestPluginWindowsByAccount.delete(scope);
  }
  return plan;
}

export function observePluginEngineCapacityQuota(
  baseEngineKey: string,
  accountId: string,
  usage: GhostHarnessUsage | null | undefined,
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
  observedPlan?: GoogleCapacityPlan,
  canWrite?: () => boolean,
): void {
  if (isAppSessionBoundaryPending() || !usage || usage.windowsTruncated || (canWrite && !canWrite())) return;
  const scopeKey = pluginCapacityAccountKey(baseEngineKey, accountId);
  if (isAntigravityProviderId(`acp-plugin:${baseEngineKey}`)) {
    const plan = store.googlePlan(scopeKey);
    if (plan !== observedPlan || (plan && !(usage.updatedAt > plan.changedAtMs && usage.updatedAt <= nowMs))) return;
  }
  ensurePluginWindowsOwner();
  if (usage.windows?.length) {
    latestPluginWindowsByAccount.set(scopeKey, usage.windows);
  }
  observeLiveWindows(
    scopeKey,
    extractPluginCapacityWindows(usage, nowMs, { includeShort: true }),
    observedPlan ? usage.updatedAt : pluginUsageObservedAtMs(usage, nowMs),
    store,
    `plugin:${baseEngineKey}`,
    canWrite,
  );
}

const PLUGIN_USAGE_MAX_READING_AGE_MS = 24 * 60 * 60_000;

function pluginUsageObservedAtMs(usage: GhostHarnessUsage, nowMs: number): number {
  const checkedAt = usage.updatedAt;
  return Number.isFinite(checkedAt) && checkedAt > nowMs - PLUGIN_USAGE_MAX_READING_AGE_MS
    ? Math.min(checkedAt, nowMs)
    : nowMs;
}

export function observeXaiCapacityQuota(
  providerId: string,
  snapshot: XaiSubscriptionUsageSnapshot | null | undefined,
  nowMs = Date.now(),
  store: SubscriptionCapacityStore = defaultStore,
): void {
  observeLiveWindows(xaiCapacityAccountKey(providerId), extractXaiCapacityWindows(snapshot, nowMs), nowMs, store, 'xai');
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
