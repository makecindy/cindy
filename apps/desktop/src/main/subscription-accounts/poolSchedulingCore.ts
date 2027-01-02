import { formatUnavailableModelGroup, reservedQuotaHold } from '@cindy/maker-shared/error-redaction';
import { matchScopedWindowForModel } from '@cindy/maker-shared/subscription-usage';
import { coolingScope, currentCooling, type ProviderGroupCooling } from '../provider-group/cooling.js';
import { fiveHourTightFor, pickRouteMember, routeMembersFull, routeSchedulingCandidates,
  type PickOptions, type SchedulableMember } from '../provider-group/scheduler.js';
import { providerGroupCodexUsageCurrent, providerGroupCodexUsageReadable, providerGroupMemberUsageState, providerGroupMemberWindows,
  providerGroupUsageSnapshot, scheduleAfterReserve } from '../provider-group/usage.js';
import { reservedWindow, toQuotaReserve, type QuotaReserve } from '../../shared/accountReserve.js';
import type { RouteStrategy } from '../../shared/routeStrategy.js';
import type { SubscriptionPoolScheduling, SubscriptionProvider } from '../../shared/subscriptionAccounts.js';

type UsageInput = Parameters<typeof providerGroupMemberUsageState>[0];

export interface PoolSchedulingMember extends SchedulableMember {
  id: string;
  unavailable?: boolean;
  reserveHold?: PoolReserveHold | null;
  usage?: { limited?: boolean };
}

export interface PoolSchedulingSummaryInput<T extends PoolSchedulingMember> {
  candidates: readonly T[];
  strategy: RouteStrategy;
  grouped: PickOptions;
  weightCounters?: PickOptions['weightCounters'];
  pinned: boolean;
  reserved?: boolean;
  pending: boolean;
  defaultAccountBound(): boolean;
}

export type PoolSchedulingSummary = { wait: true } | { wait: false; summary: SubscriptionPoolScheduling | null };

export function summarizePoolScheduling<T extends PoolSchedulingMember>(input: PoolSchedulingSummaryInput<T>): PoolSchedulingSummary {
  if (input.strategy === 'weighted' && !input.reserved) return { wait: false, summary: null };
  const eligible = input.candidates.map(member => ({ ...member,
    usable: member.usable && !member.unavailable && (member.id !== 'default' || input.defaultAccountBound()),
  }));
  const open = routeSchedulingCandidates(eligible, input.strategy, input.grouped);
  const selected = pickRouteMember(eligible, input.strategy, { ...input.grouped, weightCounters: input.weightCounters }).key;
  const next = open.find(member => member.key === selected);
  if (!next && input.pending) return { wait: true };
  const reserveHeld = !next && eligible.some(member => member.reserveHold && !member.paused && !member.usage?.limited);
  return { wait: false, summary: {
    version: 1, accounts: next && !input.pinned ? open.length : 0,
    running: next?.running ?? 0,
    totalRunning: input.candidates.reduce((sum, member) => sum + member.running, 0),
    full: !input.pinned && routeMembersFull(eligible, input.grouped),
    urgency: next?.urgency ?? null, fiveHourTight: next ? fiveHourTightFor(next) : false,
    headroom: next?.headroom ?? null,
    ...(next?.minWindowLeft !== undefined ? { minWindowLeft: next.minWindowLeft } : {}),
    ...(reserveHeld ? { reserveHeld: true as const } : {}),
  } };
}

export interface PoolAvailabilityFacts {
  authenticated: boolean;
  unavailable?: boolean;
  usage?: UsageInput;
}

export interface PoolAccountAvailabilityInput {
  provider: SubscriptionProvider;
  model: string;
  now: number;
  paused?: boolean;
  facts: PoolAvailabilityFacts | null | undefined;
  cooled(): boolean;
  signingIn(): boolean;
  defaultUnbound(): boolean;
  supportsModel(): boolean;
  legacyAllowed(): boolean;
}

function nativeModel(provider: SubscriptionProvider, model: string): string {
  return provider === 'openai' ? model.replace(/^chatgpt\//, '') : model;
}

export function poolAccountModelAvailable(input: PoolAccountAvailabilityInput): boolean {
  const { facts, provider, model } = input;
  if (input.paused || !facts?.authenticated || facts.unavailable
    || input.cooled() || input.signingIn() || input.defaultUnbound()) return false;
  if (provider === 'openai' && !input.supportsModel()) return false;
  if (!input.legacyAllowed()) return false;
  const now = input.now;
  const usage = providerGroupMemberUsageState(facts.usage ?? {}, nativeModel(provider, model),
    now, provider === 'openai' ? 'codex' : 'claude-code');
  if (provider === 'openai') return usage.quota !== null;
  if (usage.limited) return false;
  if (usage.quota !== null) return true;
  const snapshot = providerGroupUsageSnapshot(facts.usage?.claudeUsage, now);
  const scoped = matchScopedWindowForModel(snapshot?.scoped, model);
  return !!scoped && scoped.utilization < 100 && scoped.resetsAt != null && scoped.resetsAt * 1000 > now;
}

export function poolAccountModelQuotaAvailability(input: PoolAccountAvailabilityInput): boolean | null {
  const { facts, provider, model } = input;
  if (input.paused || !facts?.authenticated || facts.unavailable
    || input.cooled() || input.signingIn() || input.defaultUnbound()) return false;
  if (provider === 'openai' && !input.supportsModel()) return false;
  if (!input.legacyAllowed()) return false;
  const now = input.now;
  if (provider === 'openai') {
    const codexUsage = facts.usage?.codexUsage;
    if (!codexUsage) return null;
    const usage = providerGroupMemberUsageState({ codexUsage }, nativeModel(provider, model), now, 'codex');
    const limited = usage.limited || ('quotaSpent' in usage && usage.quotaSpent === true);
    if (limited) return false;
    return usage.quota !== null ? true : null;
  }
  const snapshot = providerGroupUsageSnapshot(facts.usage?.claudeUsage, now);
  if (!snapshot) return null;
  const usage = providerGroupMemberUsageState({ claudeUsage: snapshot }, model, now, 'claude-code');
  if (usage.limited) return false;
  if (usage.quota !== null) return true;
  const scoped = matchScopedWindowForModel(snapshot.scoped, model);
  return scoped && scoped.utilization < 100 && scoped.resetsAt != null && scoped.resetsAt * 1000 > now
    ? true : null;
}

export const NEAR_RESERVE_USAGE_TTL_MS = 30_000;
const NEAR_RESERVE_BUFFER_PERCENT = 10;
const WEEK_MS = 7 * 86_400_000;

export function claudeUsageNearReserve(usage: UsageInput, reserve: number | QuotaReserve, now: number): boolean {
  const scoped = (usage.claudeUsage?.scoped ?? []).flatMap(window => Number.isFinite(window.utilization) ? [{
    usedPercent: window.utilization, resetAtMs: window.resetsAt ? window.resetsAt * 1000 : null, windowMs: WEEK_MS,
  }] : []);
  return reservedWindow([...providerGroupMemberWindows(usage, undefined, now, 'claude-code'), ...scoped],
    toQuotaReserve(reserve), now, NEAR_RESERVE_BUFFER_PERCENT) !== null;
}

export type PoolReserveHold = 'belowReserve' | 'quotaUnreadable';

export function poolQuotaCurrent(provider: SubscriptionProvider, usage: UsageInput | null | undefined, now: number): boolean {
  return provider === 'openai' ? providerGroupCodexUsageCurrent(usage?.codexUsage, now)
    : providerGroupUsageSnapshot(usage?.claudeUsage, now) !== null;
}

function poolReserveFacts(provider: SubscriptionProvider, usage: UsageInput | null | undefined, model: string | undefined, now: number) {
  const native = model === undefined ? undefined : nativeModel(provider, model);
  const agent = provider === 'openai' ? 'codex' : 'claude-code';
  const readable = provider === 'openai' ? providerGroupCodexUsageReadable(usage?.codexUsage, native, now)
    : !!providerGroupUsageSnapshot(usage?.claudeUsage, now);
  const state = providerGroupMemberUsageState(usage ?? {}, native, now, agent);
  return { readable, limited: state.limited || ('quotaSpent' in state && state.quotaSpent === true),
    windows: providerGroupMemberWindows(usage ?? {}, native, now, agent) };
}

export function poolReserveHold(
  provider: SubscriptionProvider, usage: UsageInput | null | undefined, model: string | undefined,
  reserved: number | QuotaReserve, now: number,
): PoolReserveHold | null {
  const reserve = toQuotaReserve(reserved);
  if (reserve.percent <= 0) return null;
  const facts = poolReserveFacts(provider, usage, model, now);
  if (!facts.readable) return 'quotaUnreadable';
  return facts.limited || reservedWindow(facts.windows, reserve, now) ? 'belowReserve' : null;
}

export function poolScheduleAfterReserve(
  provider: SubscriptionProvider, usage: UsageInput | null | undefined, model: string | undefined, reserve: QuotaReserve, now: number,
) {
  return reserve.percent > 0 ? scheduleAfterReserve(poolReserveFacts(provider, usage, model, now).windows, reserve, now) : null;
}

export function poolReserveHoldError(holds: readonly PoolReserveHold[]): Error {
  return new Error('[MODEL_SELECTION_UNAVAILABLE] ' + formatUnavailableModelGroup('', [...new Set(holds)]));
}

export function poolBoundReserveHold(
  provider: SubscriptionProvider, usage: UsageInput, model: string, reserved: number | QuotaReserve, now: number,
): PoolReserveHold | false | undefined {
  const reserve = toQuotaReserve(reserved);
  const facts = poolReserveFacts(provider, usage, model, now);
  if (reserve.percent > 0 && !facts.readable) return 'quotaUnreadable';
  if (facts.limited) return 'belowReserve';
  if (!facts.windows.some(window => window.resetAtMs === null || window.resetAtMs > now)) return undefined;
  return reservedWindow(facts.windows, reserve, now) ? 'belowReserve' : false;
}

export function poolBoundBelowReserve(...args: Parameters<typeof poolBoundReserveHold>): boolean | undefined {
  const hold = poolBoundReserveHold(...args);
  return hold === undefined ? undefined : hold !== false;
}

export function poolProfileGroups<T extends { id: string }>(
  accounts: readonly T[], ownerOf: (account: T) => string, identityOf: (account: T) => string | undefined,
): T[][] {
  const groups = new Map<string, T[]>();
  for (const account of accounts) {
    const identity = identityOf(account);
    const key = JSON.stringify([ownerOf(account), identity ? 'identity' : 'profile', identity ?? account.id]);
    groups.set(key, [...groups.get(key) ?? [], account]);
  }
  return [...groups.values()];
}

export function mergePoolCooling(entries: readonly (ProviderGroupCooling | undefined)[], now: number): Record<string, number> | undefined {
  const merged: Record<string, number> = {};
  for (const entry of entries) {
    for (const [scope, until] of Object.entries(currentCooling(entry, now))) merged[scope] = Math.max(merged[scope] ?? 0, until);
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function poolCoolingFor(
  provider: SubscriptionProvider, model: string | undefined, scopes: Record<string, number> | undefined,
): { until: number; modelLimited: boolean } | undefined {
  if (!scopes) return undefined;
  const scope = coolingScope(model === undefined ? undefined : nativeModel(provider, model));
  const until = Math.max(scopes[''] ?? 0, scopes[scope] ?? 0);
  return until ? { until, modelLimited: Boolean(scope && scopes[scope]) } : undefined;
}

export function isReserveHoldError(error: unknown): boolean {
  return error instanceof Error && reservedQuotaHold(error.message) !== null;
}
