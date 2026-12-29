import {
  claudeModelFamily,
  matchScopedWindowForModel,
  type ClaudeScopedUsageWindow,
  type ClaudeSubscriptionUsageSnapshot,
  type ClaudeUsageWindow,
} from '@cindy/maker-shared/subscription-usage';

import {
  codexLimitBucketKey,
  GENERIC_BUCKET_KEYS,
  matchCodexBucketEntryForModel,
  resolveCodexBucketTable,
} from '@cindy/maker-shared/codex-usage-buckets';
import { accountUsageLimitFromWindows, claudeAccountUsageLimit } from '../../shared/accountUsageLimit.js';
import type { ProviderGroupMember, ProviderGroupMemberQuota } from '../../shared/providerGroup.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';
import { parseProviderShareInsights } from '../../shared/providerShareInsights.js';
import { PROVIDER_GROUP_FAILURE_COOLDOWN_MS } from './cooling.js';

export const PROVIDER_GROUP_USAGE_MAX_AGE_MS = 10 * 60_000;
export const PROVIDER_GROUP_USAGE_READ_TIMEOUT_MS = 1_500;
const REMOTE_USAGE_CACHE_MS = 15_000;
const MAX_CACHED_ACCOUNTS = 512;
const WEEK_MS = 7 * 86_400_000;
export const FIVE_HOURS_MS = 5 * 3_600_000;

export const PROVIDER_GROUP_FIVE_HOUR_TIGHT_PERCENT = 85;
export const PROVIDER_GROUP_FIVE_HOUR_RESET_SOON_MS = 60 * 60_000;

function fiveHourTight(usedPercent: number | undefined, resetAtMs: number | null, now: number): boolean {
  if (usedPercent === undefined || usedPercent < PROVIDER_GROUP_FIVE_HOUR_TIGHT_PERCENT) return false;
  if (resetAtMs === null) return true;
  return resetAtMs > now && resetAtMs - now > PROVIDER_GROUP_FIVE_HOUR_RESET_SOON_MS;
}

function fiveHourLeft(usedPercent: number | undefined, resetAtMs: number | null, now: number): number | null {
  if (usedPercent === undefined || !Number.isFinite(usedPercent)) return null;
  if (resetAtMs !== null && (resetAtMs <= now || resetAtMs - now <= PROVIDER_GROUP_FIVE_HOUR_RESET_SOON_MS)) return null;
  return Math.max(0, Math.min(100, 100 - usedPercent));
}

function liveWindowLeft(usedPercent: number | undefined, resetAtMs: number | null, now: number): number | null {
  if (usedPercent === undefined || !Number.isFinite(usedPercent)) return null;
  if (resetAtMs !== null && resetAtMs <= now) return null;
  return Math.max(0, Math.min(100, 100 - usedPercent));
}

function tightestLeft(values: readonly (number | null)[]): number | null {
  const known = values.filter((value): value is number => value !== null);
  return known.length > 0 ? Math.min(...known) : null;
}

function timeLeftPercent(window: ProviderGroupMemberQuota, now: number): number | null {
  if (window.resetAtMs === null) return window.usedPercent > 0 ? null : 100;
  const left = window.resetAtMs - now;
  return left > 0 ? Math.min(100, (left / window.windowMs) * 100) : null;
}

function quotaUrgency(window: ProviderGroupMemberQuota, now: number): number | null {
  const left = timeLeftPercent(window, now);
  return left === null ? null : Math.max(0, 100 - window.usedPercent) / left;
}

function quotaUrgencyWithResetCredits(
  window: ProviderGroupMemberQuota,
  now: number,
  creditExpiries: readonly number[],
): number | null {
  const urgency = quotaUrgency(window, now);
  if (urgency === null || !(window.windowMs > 0)) return urgency;
  let due = Math.max(0, 100 - window.usedPercent);
  let most = urgency;
  for (const expiresAt of creditExpiries) {
    if (!(expiresAt > now)) continue;
    due += 100;
    most = Math.max(most, due / (((expiresAt - now) / window.windowMs) * 100));
  }
  return most;
}

export const PROVIDER_GROUP_REBALANCE_MIN_GAIN = 15;

export function providerGroupRebalanceTarget(
  current: ProviderGroupMemberQuota,
  candidates: readonly { key: string; quota: ProviderGroupMemberQuota }[],
  now: number,
): string | null {
  const from = quotaUrgency(current, now);
  if (from === null) return null;
  let best: { key: string; urgency: number; quota: ProviderGroupMemberQuota } | null = null;
  for (const candidate of candidates) {
    const urgency = quotaUrgency(candidate.quota, now);
    if (urgency !== null && (!best || urgency > best.urgency)) best = { key: candidate.key, urgency, quota: candidate.quota };
  }
  if (!best || best.urgency <= from) return null;
  const left = timeLeftPercent(best.quota, now);
  return left !== null && (best.urgency - from) * left >= PROVIDER_GROUP_REBALANCE_MIN_GAIN ? best.key : null;
}

function paceOf(
  windows: readonly ProviderGroupMemberQuota[],
  now: number,
  creditExpiries: readonly number[],
): { urgency: number; window: ProviderGroupMemberQuota } | null {
  let pace: { urgency: number; window: ProviderGroupMemberQuota } | null = null;
  for (const window of windows) {
    const urgency = quotaUrgencyWithResetCredits(window, now, creditExpiries);
    if (urgency === null) return null;
    if (!pace || urgency < pace.urgency) pace = { urgency, window };
  }
  return pace;
}

function paceState(
  windows: readonly ProviderGroupMemberQuota[] | null,
  now: number,
  creditExpiries: readonly number[] = [],
  headroomWindows: readonly ProviderGroupMemberQuota[] | null = windows,
) {
  const pace = windows ? paceOf(windows, now, creditExpiries) : null;
  return {
    urgency: pace?.urgency ?? null, quota: pace?.window ?? null,
    headroom: headroomWindows && headroomWindows.length > 0
      ? Math.max(0, 100 - Math.max(...headroomWindows.map((w) => w.usedPercent)))
      : null,
  };
}

function isShortWindowMs(windowMs: number): boolean {
  return windowMs > 0 && windowMs <= FIVE_HOURS_MS;
}

export function quotaWindowsScheduleState(windows: readonly ProviderGroupMemberQuota[], now: number) {
  const live = windows.filter((w) => w.resetAtMs === null || w.resetAtMs > now);
  const full = live.filter((w) => w.usedPercent >= 100);
  const long = live.filter((w) => !isShortWindowMs(w.windowMs));
  const timedLong = long.filter((w) => w.windowMs > 0);
  const paced = timedLong.length > 0 ? timedLong : long.length > 0 ? long : live;
  const headroomWindows = long.length > 0 ? long : live;
  const minWindowLeft = tightestLeft(live.map((w) => liveWindowLeft(w.usedPercent, w.resetAtMs, now)));
  return {
    limited: full.length > 0,
    resetAtMs: full.length > 0 && full.every((w) => w.resetAtMs !== null) ? Math.max(...full.map((w) => w.resetAtMs!)) : null,
    fiveHourTight: live.some((w) => isShortWindowMs(w.windowMs) && fiveHourTight(w.usedPercent, w.resetAtMs, now)),
    fiveHourLeft: tightestLeft(live.filter((w) => isShortWindowMs(w.windowMs)).map((w) => fiveHourLeft(w.usedPercent, w.resetAtMs, now))),
    ...(minWindowLeft !== null ? { minWindowLeft } : {}),
    ...paceState(paced.length > 0 ? paced : null, now, [], headroomWindows.length > 0 ? headroomWindows : null),
  };
}

interface CodexUsageWindow {
  usedPercent?: number;
  windowMinutes: number | null;
  resetsAt: number | null;
}

interface CodexUsageBucket {
  planType?: string;
  limitId: string | null;
  limitName: string | null;
  updatedAt: number | null;
  primary: CodexUsageWindow | null;
  secondary: CodexUsageWindow | null;
}

export interface ProviderGroupCodexUsageSnapshot {
  nativeAccountPool?: boolean;
  appServerBuckets: Record<string, CodexUsageBucket> | null;
  webSnapshot: CodexUsageBucket | null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function currentSnapshot(updatedAt: unknown, now: number): boolean {
  return typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt > 0
    && now - updatedAt <= PROVIDER_GROUP_USAGE_MAX_AGE_MS && updatedAt - now <= 60_000;
}

function codexWindow(raw: unknown): CodexUsageWindow | null {
  if (raw === undefined || raw === null) return null;
  const value = record(raw);
  const minutes = value?.windowMinutes ?? value?.windowDurationMins;
  return {
    usedPercent: typeof value?.usedPercent === 'number' && Number.isFinite(value.usedPercent) && value.usedPercent >= 0
      ? Math.min(100, value.usedPercent) : undefined,
    windowMinutes: typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0
      ? minutes : null,
    resetsAt: typeof value?.resetsAt === 'number' && Number.isFinite(value.resetsAt) && value.resetsAt > 0 ? value.resetsAt : null,
  };
}

function codexBucket(raw: unknown): CodexUsageBucket | null {
  const value = record(raw);
  if (!value) return null;
  return {
    limitId: typeof value.limitId === 'string' ? value.limitId : null,
    ...(typeof value.planType === 'string' ? { planType: value.planType } : {}),
    limitName: typeof value.limitName === 'string' ? value.limitName : null,
    updatedAt: typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? value.updatedAt : null,
    primary: codexWindow(value.primary), secondary: codexWindow(value.secondary),
  };
}

export function providerGroupCodexUsageSnapshot(raw: unknown): ProviderGroupCodexUsageSnapshot | null {
  const value = record(raw);
  if (!value) return null;
  const table = resolveCodexBucketTable({ appServerBuckets: value.appServerBuckets });
  const fallback = value.source !== 'openai-web' && (value.primary || value.secondary) ? codexBucket(value) : null;
  const appServerBuckets = table
    ? Object.fromEntries(Object.entries(table).map(([key, bucket]) => [key, codexBucket(bucket)!]))
    : fallback ? { [codexLimitBucketKey(fallback)]: fallback } : null;
  const webSnapshot = codexBucket(value.webSnapshot ?? (value.source === 'openai-web' ? value : null));
  return appServerBuckets || webSnapshot ? {
    appServerBuckets, webSnapshot,
    ...(value.nativeAccountPool === true ? { nativeAccountPool: true } : {}),
  } : null;
}

export function providerGroupCodexUsageFromReads(account: unknown, rateLimits: unknown, now: number) {
  const cached = providerGroupCodexUsageSnapshot(account);
  const result = record(rateLimits);
  const latest = record(result?.rateLimits);
  if (!latest) return cached;
  const table = resolveCodexBucketTable({ byLimitId: result?.rateLimitsByLimitId })
    ?? { [codexLimitBucketKey(latest)]: latest };
  return providerGroupCodexUsageSnapshot({
    appServerBuckets: Object.fromEntries(Object.entries(table).map(([key, bucket]) => [key, {
      ...bucket, planType: bucket.planType ?? latest.planType, updatedAt: now,
    }])),
    webSnapshot: cached?.webSnapshot,
  });
}

function codexUsageState(
  snapshot: ProviderGroupCodexUsageSnapshot,
  model: string | null | undefined,
  now: number,
  agentKind?: string,
  resetCreditExpiries: readonly number[] = [],
) {
  const web = !snapshot.nativeAccountPool
    && ((agentKind !== undefined && agentKind !== 'codex') || model?.startsWith('chatgpt/') === true);
  const entry = web ? null : matchCodexBucketEntryForModel(snapshot.appServerBuckets,
    snapshot.nativeAccountPool ? model?.replace(/^chatgpt\//, '') : model, now);
  const bucket = web ? snapshot.webSnapshot : entry?.[1] ?? null;
  if (!bucket || !currentSnapshot(bucket.updatedAt, now)) return providerGroupUsageState(null, model, now);
  const credits = entry && GENERIC_BUCKET_KEYS.has(entry[0]) ? resetCreditExpiries : [];
  const windows = [bucket.primary, bucket.secondary].filter((w): w is CodexUsageWindow => w !== null);
  const limit = accountUsageLimitFromWindows(windows.flatMap((w) => w.usedPercent === undefined
    ? [] : [{ usedPercent: w.usedPercent, resetsAtSec: w.resetsAt }]), now);
  const current = (w: CodexUsageWindow) => w.usedPercent !== undefined && (!w.resetsAt || w.resetsAt * 1000 > now);
  const timed = windows.filter((w) => w.windowMinutes !== null);
  const long = timed.filter((w) => w.windowMinutes! * 60_000 > FIVE_HOURS_MS);
  const paced = long.length > 0 ? long : timed;
  const tight = timed.some((w) => w.windowMinutes! * 60_000 <= FIVE_HOURS_MS
    && fiveHourTight(w.usedPercent, w.resetsAt ? w.resetsAt * 1000 : null, now));
  const minWindowLeft = tightestLeft(windows.map((w) =>
    liveWindowLeft(w.usedPercent, w.resetsAt ? w.resetsAt * 1000 : null, now)));
  return {
    ...(snapshot.nativeAccountPool ? { limited: false, resetAtMs: null } : limit),
    ...(snapshot.nativeAccountPool && limit?.limited === true ? { quotaSpent: true as const } : {}),
    fiveHourTight: tight,
    fiveHourLeft: tightestLeft(timed.filter((w) => w.windowMinutes! * 60_000 <= FIVE_HOURS_MS)
      .map((w) => fiveHourLeft(w.usedPercent, w.resetsAt ? w.resetsAt * 1000 : null, now))),
    ...(minWindowLeft !== null ? { minWindowLeft } : {}),
    ...paceState(paced.length > 0 && paced.every(current)
      ? paced.map((w) => ({
        usedPercent: w.usedPercent!, resetAtMs: w.resetsAt ? w.resetsAt * 1000 : null, windowMs: w.windowMinutes! * 60_000,
      }))
      : null, now, credits),
  };
}

interface ProviderGroupShareQuotaAccount {
  updatedAt: number;
  windows: ProviderGroupMemberQuota[];
  scoped?: ClaudeScopedUsageWindow[];
}

export interface ProviderGroupShareQuotaSnapshot extends ProviderGroupShareQuotaAccount {
  otherAccounts?: ProviderGroupShareQuotaAccount[];
  completeSingleAccount?: true;
  providerKind?: 'claude' | 'openai' | 'other';
}

const SHARE_WINDOW_FALLBACK_MS = { session: FIVE_HOURS_MS, week: WEEK_MS } as const;

export function providerGroupShareQuotaFromInsights(
  raw: unknown,
  now: number,
  options?: { providerKind?: 'claude' | 'openai' | 'other' },
): ProviderGroupShareQuotaSnapshot | null {
  const view = parseProviderShareInsights(raw);
  if (!view?.capabilities.quota || view.status.quota !== 'ready' || !view.quota) return null;
  const candidates: { exhausted: boolean; remaining: number; account: ProviderGroupShareQuotaAccount }[] = [];
  for (const account of view.quota.accounts) {
    if (account.state !== 'ready' || account.balance || account.updatedAt === null) continue;
    const week = account.windows.find((window) => window.kind === 'week');
    if (options?.providerKind !== 'claude' && (!week || (week.resetsAt !== null && week.resetsAt <= now))) continue;
    const exhausted = account.windows.some((window) =>
      window.kind !== 'scoped'
      && window.remainingPercent <= 0
      && (window.resetsAt === null || window.resetsAt > now));
    const scoped: ClaudeScopedUsageWindow[] = account.windows.flatMap((window) => {
      if (window.kind !== 'scoped' || typeof window.label !== 'string' || !window.label.trim()) return [];
      return [{
        modelDisplayName: window.label,
        utilization: Math.min(100, Math.max(0, 100 - window.remainingPercent)),
        resetsAt: window.resetsAt !== null && window.resetsAt > 0 ? window.resetsAt / 1000 : null,
      }];
    });
    const snapshot = shareQuotaAccountSnapshot({
      updatedAt: account.updatedAt,
      windows: account.windows.flatMap((window) => window.kind === 'scoped' ? [] : [{
        usedPercent: 100 - window.remainingPercent,
        resetAtMs: window.resetsAt,
        windowMs: window.windowMinutes && window.windowMinutes > 0
          ? window.windowMinutes * 60_000 : SHARE_WINDOW_FALLBACK_MS[window.kind],
      }]),
      scoped,
    }, now);
    if (snapshot) candidates.push({ exhausted, remaining: week?.remainingPercent ?? -1, account: snapshot });
  }
  candidates.sort((left, right) => Number(left.exhausted) - Number(right.exhausted) || right.remaining - left.remaining);
  const [best, ...rest] = candidates;
  return best ? {
    ...best.account,
    ...(options?.providerKind === 'claude' && !view.quota.group && !view.quota.partial && view.quota.accounts.length === 1
      ? { completeSingleAccount: true } : {}),
    ...(options?.providerKind !== 'openai' && rest.length > 0 ? { otherAccounts: rest.map(candidate => candidate.account) } : {}),
    ...(options?.providerKind ? { providerKind: options.providerKind } : {}),
  } : null;
}

export function providerGroupShareQuotaSnapshot(raw: unknown, now: number): ProviderGroupShareQuotaSnapshot | null {
  const value = record(raw);
  if (!value) return null;
  const accounts = [value, ...(Array.isArray(value.otherAccounts) ? value.otherAccounts : [])]
    .flatMap(rawAccount => shareQuotaAccountSnapshot(rawAccount, now) ?? []);
  const [best, ...rest] = accounts;
  if (!best) return null;
  const providerKind = value.providerKind === 'claude' || value.providerKind === 'openai' || value.providerKind === 'other'
    ? value.providerKind : undefined;
  return {
    ...best,
    ...(rest.length > 0 ? { otherAccounts: rest } : {}),
    ...(providerKind ? { providerKind } : {}),
    ...(value.completeSingleAccount === true && !value.otherAccounts ? { completeSingleAccount: true } : {}),
  };
}

function shareQuotaAccountSnapshot(raw: unknown, now: number): ProviderGroupShareQuotaAccount | null {
  const value = record(raw);
  if (!value || !currentSnapshot(value.updatedAt, now) || !Array.isArray(value.windows)) return null;
  const windows = value.windows.flatMap((item): ProviderGroupMemberQuota[] => {
    const window = record(item);
    const used = window?.usedPercent;
    const reset = window?.resetAtMs;
    const length = window?.windowMs;
    return typeof used === 'number' && Number.isFinite(used) && used >= 0
      && (reset === null || (typeof reset === 'number' && Number.isFinite(reset) && reset > 0))
      && typeof length === 'number' && Number.isFinite(length) && length > 0
      ? [{ usedPercent: Math.min(100, used), resetAtMs: reset as number | null, windowMs: length }] : [];
  });
  const scoped = (Array.isArray(value.scoped) ? value.scoped : []).flatMap((rawWindow): ClaudeScopedUsageWindow[] => {
    const item = record(rawWindow);
    const window = windowOf(rawWindow);
    if (!window || typeof item?.modelDisplayName !== 'string') return [];
    return [{ ...window, modelDisplayName: item.modelDisplayName, modelId: typeof item.modelId === 'string' ? item.modelId : null }];
  });
  return windows.length > 0 || scoped.length > 0
    ? {
        updatedAt: value.updatedAt as number,
        windows,
        ...(scoped.length > 0 ? { scoped } : {}),
      }
    : null;
}

function sharedClaudeAccountState(account: ProviderGroupShareQuotaAccount, model: string | null | undefined, now: number) {
  const scoped = matchScopedWindowForModel(account.scoped, model);
  const limit = accountUsageLimitFromWindows([
    ...account.windows.map(window => ({ usedPercent: window.usedPercent,
      resetsAtSec: window.resetAtMs === null ? null : window.resetAtMs / 1000 })),
    ...(scoped ? [{ usedPercent: scoped.utilization, resetsAtSec: scoped.resetsAt }] : []),
  ], now);
  const state = quotaWindowsScheduleState(account.windows, now);
  const scopedLeft = scoped ? liveWindowLeft(scoped.utilization, scoped.resetsAt ? scoped.resetsAt * 1000 : null, now) : null;
  const minWindowLeft = tightestLeft([state.minWindowLeft ?? null, scopedLeft]);
  return { state: { ...state, ...(minWindowLeft !== null ? { minWindowLeft } : {}), ...limit }, scopedLeft };
}

function singleClaudeQuotaCycleChanged(
  account: ProviderGroupShareQuotaAccount, model: string, now: number, resetAtMs: number, reportedAt: number,
): boolean {
  if (account.updatedAt < reportedAt + PROVIDER_GROUP_FAILURE_COOLDOWN_MS || account.updatedAt > now
    || !claudeModelFamily(model) || account.windows.length !== 2) return false;
  const session = account.windows.find(w => w.windowMs === FIVE_HOURS_MS);
  const week = account.windows.find(w => w.windowMs === WEEK_MS);
  if (!session?.resetAtMs || !week?.resetAtMs || session.usedPercent >= 100 || week.usedPercent >= 100
    || session.resetAtMs <= now || session.resetAtMs > account.updatedAt + FIVE_HOURS_MS
    || week.resetAtMs > account.updatedAt + WEEK_MS) return false;
  const scoped = matchScopedWindowForModel(account.scoped, model);
  if (scoped && (scoped.utilization >= 100 || !scoped.resetsAt || scoped.resetsAt * 1000 <= now)) return false;
  return session.resetAtMs + FIVE_HOURS_MS < resetAtMs && resetAtMs + FIVE_HOURS_MS < week.resetAtMs;
}

export function sharedClaudeQuotaConfirmsReplacement(
  raw: ProviderGroupShareQuotaSnapshot | null | undefined, model: string, now: number, resetAtMs: number, reportedAt: number,
): boolean {
  const snapshot = providerGroupShareQuotaSnapshot(raw, now);
  if (snapshot?.providerKind !== 'claude') return false;
  if (!snapshot.otherAccounts?.length) {
    return snapshot.completeSingleAccount === true && singleClaudeQuotaCycleChanged(snapshot, model, now, resetAtMs, reportedAt);
  }
  let matched = false;
  let replacement = false;
  const longCooldown = resetAtMs - reportedAt > PROVIDER_GROUP_FAILURE_COOLDOWN_MS;
  let healthyAccounts = 0;
  for (const account of [snapshot, ...snapshot.otherAccounts]) {
    if (account.updatedAt <= reportedAt || account.updatedAt > now) continue;
    const { state, scopedLeft } = sharedClaudeAccountState(account, model, now);
    if (state.limited) {
      if (state.resetAtMs === resetAtMs) matched = true;
    } else if ((state.minWindowLeft ?? 0) > 0) {
      const live = account.windows.filter(w => w.resetAtMs === null || w.resetAtMs > now);
      if (!live.some(w => !isShortWindowMs(w.windowMs))) continue;
      replacement = true;
      if (longCooldown && live.some(w => isShortWindowMs(w.windowMs))) {
        healthyAccounts++;
        if ((scopedLeft ?? 0) > 0 || healthyAccounts >= 2) return true;
      }
    }
    if (matched && replacement) return true;
  }
  return false;
}

export function providerGroupMemberUsageState(
  member: {
    claudeUsage?: ClaudeSubscriptionUsageSnapshot | null;
    codexUsage?: ProviderGroupCodexUsageSnapshot | null;
    codexResetCreditExpiries?: readonly number[] | null;
    shareQuota?: ProviderGroupShareQuotaSnapshot | null;
  },
  model: string | null | undefined,
  now: number,
  agentKind?: string,
) {
  if (member.shareQuota) {
    const snapshot = providerGroupShareQuotaSnapshot(member.shareQuota, now);
    const state = quotaWindowsScheduleState(snapshot?.windows ?? [], now);
    const isClaudeShare = snapshot?.providerKind === 'claude'
      || (snapshot?.providerKind !== 'openai' && (agentKind === 'claude-code' || claudeModelFamily(model) !== null));
    if (!isClaudeShare || !snapshot) return { ...state, limited: false, resetAtMs: null };
    let nextReset: number | null = null;
    let best: typeof state | undefined;
    for (const account of [snapshot, ...(snapshot.otherAccounts ?? [])]) {
      const candidate = sharedClaudeAccountState(account, model, now).state;
      if (!candidate.limited) {
        if (!best || (candidate.minWindowLeft ?? -1) > (best.minWindowLeft ?? -1)) best = candidate;
      } else if (candidate.resetAtMs !== null) {
        nextReset = Math.min(nextReset ?? candidate.resetAtMs, candidate.resetAtMs);
      }
    }
    return best ?? { ...state, limited: true, resetAtMs: nextReset };
  }
  return member.codexUsage
    ? codexUsageState(member.codexUsage, model, now, agentKind, member.codexResetCreditExpiries ?? [])
    : providerGroupUsageState(member.claudeUsage, model, now);
}

function windowOf(raw: unknown): ClaudeUsageWindow | null {
  const value = record(raw);
  if (!value || typeof value.utilization !== 'number' || !Number.isFinite(value.utilization) || value.utilization < 0) return null;
  return {
    utilization: Math.min(100, value.utilization),
    resetsAt: typeof value.resetsAt === 'number' && Number.isFinite(value.resetsAt) && value.resetsAt > 0 ? value.resetsAt : null,
  };
}

export function providerGroupUsageSnapshot(raw: unknown, now: number): ClaudeSubscriptionUsageSnapshot | null {
  const value = record(raw);
  if (!value || !currentSnapshot(value.updatedAt, now)) return null;
  return {
    updatedAt: value.updatedAt as number,
    fiveHour: windowOf(value.fiveHour),
    sevenDay: windowOf(value.sevenDay),
    scoped: (Array.isArray(value.scoped) ? value.scoped : []).flatMap((rawWindow) => {
      const item = record(rawWindow);
      const window = windowOf(rawWindow);
      if (!window || typeof item?.modelDisplayName !== 'string') return [];
      return [{ ...window, modelDisplayName: item.modelDisplayName, modelId: typeof item.modelId === 'string' ? item.modelId : null }];
    }),
    rateLimitStatus: typeof value.rateLimitStatus === 'string' ? value.rateLimitStatus : null,
    representativeClaim: typeof value.representativeClaim === 'string' ? value.representativeClaim : null,
    ...(typeof value.usingOverage === 'boolean' ? { usingOverage: value.usingOverage } : {}),
  };
}

export function providerGroupUsageState(raw: unknown, model: string | null | undefined, now: number) {
  const snapshot = providerGroupUsageSnapshot(raw, now);
  const limit = claudeAccountUsageLimit(snapshot, model, now);
  const current = (w: ClaudeUsageWindow | null | undefined) =>
    w && (!w.resetsAt || w.resetsAt * 1000 > now) ? w : null;
  const sevenDay = current(snapshot?.sevenDay);
  const scoped = matchScopedWindowForModel(snapshot?.scoped, model);
  const scopedWeek = current(scoped);
  const fiveHour = snapshot?.fiveHour;
  const minWindowLeft = tightestLeft([
    fiveHour ? liveWindowLeft(fiveHour.utilization, fiveHour.resetsAt ? fiveHour.resetsAt * 1000 : null, now) : null,
    sevenDay ? liveWindowLeft(sevenDay.utilization, sevenDay.resetsAt ? sevenDay.resetsAt * 1000 : null, now) : null,
    scopedWeek ? liveWindowLeft(scopedWeek.utilization, scopedWeek.resetsAt ? scopedWeek.resetsAt * 1000 : null, now) : null,
  ]);
  return {
    limited: limit?.limited ?? false,
    resetAtMs: limit?.resetAtMs ?? null,
    fiveHourTight: fiveHour ? fiveHourTight(fiveHour.utilization, fiveHour.resetsAt ? fiveHour.resetsAt * 1000 : null, now) : false,
    fiveHourLeft: fiveHour ? fiveHourLeft(fiveHour.utilization, fiveHour.resetsAt ? fiveHour.resetsAt * 1000 : null, now) : null,
    ...(minWindowLeft !== null ? { minWindowLeft } : {}),
    ...paceState(sevenDay && (!scoped || scopedWeek)
      ? [sevenDay, ...(scopedWeek ? [scopedWeek] : [])].map((w) => ({
        usedPercent: w.utilization, resetAtMs: w.resetsAt ? w.resetsAt * 1000 : null, windowMs: WEEK_MS,
      }))
      : null, now),
  };
}

export interface ProviderGroupUsageReaderDeps<T> {
  readLocal(providerId: string): Promise<unknown>;
  readRemote(deviceId: string, providerId: string): Promise<unknown>;
  isCurrent(): boolean;
  now(): number;
  parseSnapshot(raw: unknown, now: number): T | null;
  cacheLocal?: boolean;
  readShares?: boolean;
  captureCurrent?(member: ProviderGroupMember): () => boolean;
}

export interface ProviderGroupUsageInvalidation {
  agentDeviceId?: string;
  providerIds?: readonly string[];
  preservePending?: boolean;
}

export function providerGroupUsageMatches(key: string, scope?: ProviderGroupUsageInvalidation): boolean {
  const [deviceId, providerId] = JSON.parse(key) as [string | null, string];
  return (scope?.agentDeviceId === undefined || (deviceId ?? '') === scope.agentDeviceId)
    && (scope?.providerIds === undefined || scope.providerIds.includes(providerId));
}

export function createProviderGroupUsageReader<T>(deps: ProviderGroupUsageReaderDeps<T>) {
  const cached = new Map<string, { at: number; snapshot: T | null; refresh: boolean; current: () => boolean }>();
  const pending = new Map<string, { result: Promise<T | null>; refresh: boolean; current: () => boolean }>();

  const readable = (member: ProviderGroupMember) => {
    const share = member.kind === 'share' || (!!member.agentDeviceId && isProviderShareAgentDeviceId(member.agentDeviceId));
    return deps.readShares ? member.kind === 'share' && isProviderShareAgentDeviceId(member.agentDeviceId) : !share;
  };

  async function bounded(promise: Promise<T | null>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([promise, new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), PROVIDER_GROUP_USAGE_READ_TIMEOUT_MS);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    peek(member: ProviderGroupMember): T | null {
      if (!deps.isCurrent() || !readable(member)
        || (member.kind === 'local' && !deps.cacheLocal)) return null;
      const previous = cached.get(JSON.stringify([member.agentDeviceId, member.providerId]));
      return previous?.current() && deps.now() - previous.at < REMOTE_USAGE_CACHE_MS
        ? deps.parseSnapshot(previous.snapshot, deps.now()) : null;
    },
    async read(member: ProviderGroupMember): Promise<T | null> {
      if (!deps.isCurrent() || !readable(member)) return null;
      const key = JSON.stringify([member.agentDeviceId, member.providerId]);
      const previous = cached.get(key);
      if ((member.kind !== 'local' || deps.cacheLocal) && previous?.current() && !previous.refresh
        && deps.now() - previous.at < REMOTE_USAGE_CACHE_MS) {
        return deps.parseSnapshot(previous.snapshot, deps.now());
      }
      let request = pending.get(key);
      if (request && !request.current()) { pending.delete(key); request = undefined; }
      if (!request) {
        if (pending.size >= MAX_CACHED_ACCOUNTS) return null;
        const current = deps.captureCurrent?.(member) ?? deps.isCurrent;
        const entry = { result: null! as Promise<T | null>, refresh: false, current };
        request = entry;
        entry.result = Promise.resolve().then(async () => {
          if (!deps.isCurrent() || !current()) return null;
          const raw = member.kind === 'local'
            ? await deps.readLocal(member.providerId)
            : await deps.readRemote(member.agentDeviceId!, member.providerId);
          return deps.isCurrent() && current() ? deps.parseSnapshot(raw, deps.now()) : null;
        }).catch(() => null).then((snapshot) => {
          if (pending.get(key) !== request) return null;
          pending.delete(key);
          if (deps.isCurrent() && current() && (member.kind !== 'local' || deps.cacheLocal)) {
            if (cached.size >= MAX_CACHED_ACCOUNTS) cached.delete(cached.keys().next().value!);
            cached.set(key, { at: deps.now(), snapshot, refresh: entry.refresh, current });
          }
          return snapshot;
        });
        pending.set(key, request);
      }
      const snapshot = await bounded(request.result);
      if (snapshot === null && previous?.current() && cached.get(key) === previous
        && deps.now() - previous.at < REMOTE_USAGE_CACHE_MS) {
        return deps.parseSnapshot(previous.snapshot, deps.now());
      }
      return deps.isCurrent() && request.current() ? deps.parseSnapshot(snapshot, deps.now()) : null;
    },
    invalidate(scope?: ProviderGroupUsageInvalidation) {
      for (const [key, entry] of cached) {
        if (!providerGroupUsageMatches(key, scope)) continue;
        if (scope?.preservePending) entry.refresh = true;
        else cached.delete(key);
      }
      if (!scope?.preservePending) {
        for (const key of pending.keys()) if (providerGroupUsageMatches(key, scope)) pending.delete(key);
      } else {
        for (const [key, entry] of pending) if (providerGroupUsageMatches(key, scope)) entry.refresh = true;
      }
    },
  };
}
