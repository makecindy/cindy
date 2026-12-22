import type {
  ModelGroupCandidate,
  ModelGroupRoute,
  ModelGroupResolveRequest,
  ModelGroupTier,
  ModelGroupTraceEntry,
  ModelGroupTraceQuota,
  ModelGroupTraceWhy,
} from '../../shared/modelGroups.js';
import {
  DEFAULT_MODEL_GROUP_TIER,
  modelGroupCandidateKey,
  modelGroupCandidateRowKey,
  modelGroupSourceKey,
  modelGroupWeight,
} from '../../shared/modelGroups.js';
import { fiveHourTightFor, pickRouteMember, type RouteWeightStep } from '../provider-group/scheduler.js';
import { FIVE_HOURS_MS, quotaWindowsScheduleState } from '../provider-group/usage.js';
import {
  autoUsageCandidateWeight,
  effectiveRemainingTimeFactor,
  projectedQuotaWastePercent,
  type AutoUsageProfileSnapshot,
} from './autoUsageProfile.js';

export interface ModelGroupInnerQuota {
  providerGroupMemberAvailable?: true;
  limited: boolean;
  limitedUntilMs?: number | null;
  urgency: number | null;
  fiveHourTight: boolean;
  headroom: number | null;
  minWindowLeft?: number | null;
}

export interface ModelGroupCandidateFactsOptions {
  remoteInvocableOnly?: boolean;
  sshHostId?: string;
  cachedQuota?: boolean;
  freshQuota?: boolean;
  continuingSourceKey?: string;
  boundQuotaSource?: { key: string; accountId: string };
  failoverCovers?: ReadonlyMap<string, readonly string[]>;
}

export interface ModelGroupCandidateFacts {
  available: boolean;
  modelName: string;
  sourceName: string;
  windows: readonly ModelGroupTraceQuota[] | null;
  inner?: ModelGroupInnerQuota | null;
  price?: number | null;
  acceptsImage?: boolean;
  contextWindow?: number | null;
  providerType?: string | null;
  payAsYouGo?: boolean;
  credits?: true;
  soleSubscriptionAccount?: true;
  excludeLimitedFallback?: true;
  coolingUntilMs?: number | null;
  sameAccountFailoverFor?: readonly string[];
  running?: number;
  qualityPenalty?: number;
  effort?: string;
  fastMode?: true | 'ultrafast';
}

export function modelGroupCandidateHasQuota(
  candidate: ModelGroupCandidate,
  fact: ModelGroupCandidateFacts | undefined,
  now: number,
  route?: Pick<ModelGroupRoute, 'reservePercent'>,
): boolean {
  if (candidate.off || !fact?.available) return false;
  const limited = fact.inner?.limited ?? (fact.windows ? quotaWindowsScheduleState(fact.windows, now).limited : false);
  if (limited) return false;
  const reservePercent = route ? candidateReservePercent(route, candidate) : (candidate.via?.reservePercent ?? 0);
  return !quotaBelowReserve(fact.windows, fact.inner, reservePercent, now).hit;
}

export function modelGroupCandidateHasCreditsFallback(
  candidate: ModelGroupCandidate,
  fact: ModelGroupCandidateFacts | undefined,
  now: number,
  route?: Pick<ModelGroupRoute, 'reservePercent'>,
): boolean {
  if (candidate.off || !fact?.available || fact.credits !== true || candidate.allowCredits !== true) return false;
  const limited = fact.inner?.limited ?? (fact.windows ? quotaWindowsScheduleState(fact.windows, now).limited : false);
  if (!limited) return false;
  const reservePercent = route ? candidateReservePercent(route, candidate) : (candidate.via?.reservePercent ?? 0);
  return !quotaBelowReserve(fact.windows, fact.inner, reservePercent, now).hit;
}

export interface ModelGroupPick {
  index: number | null;
  trace: ModelGroupTraceEntry[];
  creditsExcludedIndices?: number[];
  image?: 'applied' | 'fallback';
  weightStep?: RouteWeightStep;
  innerWeightStep?: RouteWeightStep;
}

export function modelGroupChannelSourceKey(candidate: ModelGroupCandidate): string {
  return JSON.stringify([candidate.via?.key ?? null, modelGroupSourceKey(candidate)]);
}

export function modelGroupHeadroom(
  windows: readonly ModelGroupTraceQuota[] | null,
  now: number,
): { left: number; window: ModelGroupTraceQuota } | null {
  const live = (windows ?? []).filter((window) => window.resetAtMs === null || window.resetAtMs > now);
  const long = live.filter((window) => window.windowMs > FIVE_HOURS_MS);
  let tightest: { left: number; window: ModelGroupTraceQuota } | null = null;
  for (const window of long.length > 0 ? long : live) {
    const left = Math.max(0, 100 - window.usedPercent);
    if (!tightest || left < tightest.left) tightest = { left, window };
  }
  return tightest;
}

export function candidateReservePercent(
  route: Pick<ModelGroupRoute, 'reservePercent'>,
  candidate: { reservePercent?: number; via?: { reservePercent?: number } },
): number {
  return Math.max(route.reservePercent ?? 0, candidate.reservePercent ?? 0, candidate.via?.reservePercent ?? 0);
}

export function quotaBelowReserve(
  windows: readonly ModelGroupTraceQuota[] | null | undefined,
  inner: ModelGroupInnerQuota | null | undefined,
  reservePercent: number,
  now: number,
): { hit: boolean; quota: ModelGroupTraceQuota | null } {
  if (reservePercent <= 0) return { hit: false, quota: null };
  if (inner) {
    if (inner.limited) return { hit: true, quota: null };
    const tightestInnerLeft = typeof inner.minWindowLeft === 'number' && Number.isFinite(inner.minWindowLeft)
      ? (typeof inner.headroom === 'number' && Number.isFinite(inner.headroom)
          ? Math.min(inner.minWindowLeft, inner.headroom)
          : inner.minWindowLeft)
      : (typeof inner.headroom === 'number' && Number.isFinite(inner.headroom) ? inner.headroom : null);
    if (tightestInnerLeft !== null && tightestInnerLeft <= reservePercent) {
      return { hit: true, quota: null };
    }
    return { hit: false, quota: null };
  }
  const live = (windows ?? []).filter((window) => window.resetAtMs === null || window.resetAtMs > now);
  if (live.length > 0) {
    let tightest: { left: number; window: ModelGroupTraceQuota } | null = null;
    for (const window of live) {
      const left = Math.max(0, 100 - window.usedPercent);
      if (!tightest || left < tightest.left) tightest = { left, window };
    }
    if (tightest && tightest.left <= reservePercent) {
      return { hit: true, quota: tightest.window };
    }
  }
  return { hit: false, quota: null };
}

function keepsCurrent(
  strategy: ModelGroupRoute['strategy'],
  keep: { index: number; headroom: number | null },
  picked: { index: number; headroom: number | null },
  facts: readonly ModelGroupCandidateFacts[],
): boolean {
  switch (strategy) {
    case 'rotate':
    case 'weighted':
    case 'drain':
      return true;
    case 'cheapest':
      return costOf(facts[keep.index]) <= costOf(facts[picked.index]);
    case 'headroom':
      if (picked.headroom === null) return true;
      return keep.headroom !== null && picked.headroom - keep.headroom < KEEP_HEADROOM_GAP;
    default:
      return false;
  }
}

function costOf(fact: ModelGroupCandidateFacts | undefined): number {
  if (fact?.windows) return 0;
  return typeof fact?.price === 'number' && Number.isFinite(fact.price) && fact.price >= 0
    ? fact.price
    : Number.POSITIVE_INFINITY;
}

const AUTO_UNKNOWN_QUOTA_SCORE = 0.78;
const AUTO_USAGE_FULL_CONFIDENCE = 2.5;
const AUTO_RUNNING_PENALTY = 0.30;
const AUTO_SOFT_ROTATE_GAP = 0.06;
const AUTO_KEEP_SCORE_GAP = 0.25;
const KEEP_HEADROOM_GAP = 20;

interface AutoRowInput {
  preservesContext: boolean;
  candidate: ModelGroupRoute['candidates'][number];
  index: number;
  key: string;
  usable: boolean;
  limited: boolean;
  tight: boolean;
  urgency: number | null;
  quota: ModelGroupTraceQuota | null;
  payAsYouGo: boolean;
  tier: ModelGroupTier;
  running: number;
  taskFit: number;
  qualityPenalty: number;
}

function nextAutoCandidate<T extends { row: AutoRowInput }>(band: readonly T[], lastPickedKey?: string | null): T {
  const previous = band.findIndex(({ row }) => row.key === lastPickedKey);
  return band[(previous + 1) % band.length];
}

function autoQuotaScore(urgency: number | null, waste: number | null): number {
  if (urgency === null) return AUTO_UNKNOWN_QUOTA_SCORE;
  const surplus = Math.max(0, urgency - 1) * 0.12;
  const forecast = (waste ?? 0) * 0.006;
  return Math.max(0.05, Math.min(1, urgency)) + Math.min(0.24, Math.max(surplus, forecast));
}

function quotaRevisitPool<T extends { row: AutoRowInput; quotaScore: number; pace: number }>(
  scored: T[],
  current: AutoRowInput | undefined,
): T[] {
  const kept = current && scored.find(item => item.row === current);
  if (!kept || scored.some(({ row }) =>
    row.taskFit !== kept.row.taskFit || row.qualityPenalty !== kept.row.qualityPenalty)) return scored;
  const byQuota = scored.filter(item => item.quotaScore - kept.quotaScore > AUTO_KEEP_SCORE_GAP)
    .sort((a, b) => b.quotaScore - a.quotaScore || b.pace - a.pace);
  const best = byQuota[0];
  if (!best) return [kept];
  return byQuota.filter(item => best.quotaScore - item.quotaScore <= AUTO_SOFT_ROTATE_GAP
    && (item.row.preservesContext || best.pace - item.pace <= AUTO_SOFT_ROTATE_GAP));
}

function pickWithinTier<T extends AutoRowInput>(
  pool: readonly T[],
  options: {
    now: number;
    lastPickedKey?: string | null;
    usageProfile?: AutoUsageProfileSnapshot | null;
    keepKey?: string | null;
  },
): { picked: T; why: ModelGroupTraceWhy } {
  const { now, lastPickedKey, usageProfile, keepKey } = options;
  const current = keepKey ? pool.find(row => row.key === keepKey) : undefined;
  const enriched = pool.map((row) => {
    const timeFactor = row.urgency !== null
      ? effectiveRemainingTimeFactor(usageProfile, now, row.quota?.resetAtMs ?? null)
      : 1;
    const effectiveUrgency = row.urgency !== null ? row.urgency / timeFactor : null;
    const usageWeight = autoUsageCandidateWeight(usageProfile, row.candidate);
    return { row, effectiveUrgency, usageWeight };
  });
  const totalUsageWeight = enriched.reduce((sum, item) => sum + item.usageWeight, 0);
  const confidence = Math.min(1, totalUsageWeight / AUTO_USAGE_FULL_CONFIDENCE);
  const scored = enriched.map(({ row, effectiveUrgency, usageWeight }) => {
    const waste = projectedQuotaWastePercent(usageProfile, row.candidate, row.quota, now);
    const quotaScore = autoQuotaScore(effectiveUrgency, waste);
    const baseScore = quotaScore - row.qualityPenalty + row.taskFit;
    const totalScore = row === current ? baseScore : baseScore - row.running * AUTO_RUNNING_PENALTY;
    const preference = totalUsageWeight > 0 ? confidence * usageWeight / totalUsageWeight : 0;
    return { row, pace: effectiveUrgency ?? AUTO_UNKNOWN_QUOTA_SCORE, quotaScore, baseScore, totalScore, preference };
  });

  const contenders = quotaRevisitPool(scored, current);
  const sorted = [...contenders].sort((a, b) => b.totalScore - a.totalScore || a.row.index - b.row.index);
  const leader = sorted[0];
  const close = sorted.filter(item => leader.totalScore - item.totalScore <= AUTO_SOFT_ROTATE_GAP
    && item.row.running <= leader.row.running);
  const bestFit = Math.max(...close.map(item => item.row.taskFit));
  const band = close.filter(item => item.row.taskFit === bestFit);
  const kept = current ? contenders.find(item => item.row === current && item.row.taskFit >= bestFit
    && leader.totalScore - item.totalScore <= AUTO_KEEP_SCORE_GAP) : undefined;
  const nearby = keepKey ? band.find(item => item.row.preservesContext) : undefined;
  const strongest = Math.max(...band.map(item => item.preference));
  const preferred = band.filter(item => strongest - item.preference <= 0.1);
  const winner = kept ?? nearby ?? nextAutoCandidate(preferred, lastPickedKey);
  const bestWithoutBusy = contenders.reduce((top, item) => item.baseScore > top.baseScore ? item : top);
  let why: ModelGroupTraceWhy;
  if (!kept && !nearby && preferred.length < band.length) {
    why = 'usageHabit';
  } else if (!kept && bestWithoutBusy.row.running > winner.row.running) {
    why = 'lessBusy';
  } else if (winner !== leader || scored.some(item => item.row.taskFit || item.row.qualityPenalty)) {
    why = 'autoBalance';
  } else if (winner.row.urgency !== null) {
    why = 'expiring';
  } else {
    why = scored.every(item => item.row.urgency === null) ? 'order' : 'autoBalance';
  }
  return { picked: winner.row, why };
}

function preferRecoveryPeers<T extends AutoRowInput>(
  rows: readonly T[],
  priority?: (candidate: AutoRowInput['candidate']) => number,
): readonly T[] {
  if (!priority || rows.length < 2) return rows;
  const ranks = rows.map(row => priority(row.candidate));
  const best = Math.min(...ranks);
  return rows.filter((_, index) => ranks[index] === best);
}

function pickAutoCandidate<T extends AutoRowInput>(
  ready: readonly T[],
  enabled: readonly T[],
  options: {
    now: number;
    lastPickedKey?: string | null;
    usageProfile?: AutoUsageProfileSnapshot | null;
    keepKey?: string | null;
    recoveryPriority?: (candidate: AutoRowInput['candidate']) => number;
  },
): { picked: T; why: ModelGroupTraceWhy } {
  const tier = ready.some(row => row.tier === 'primary') ? 'primary'
    : ready.some(row => row.tier === 'secondary') ? 'secondary' : 'fallback';
  const peers = ready.filter(row => row.tier === tier);
  const eligible = preferRecoveryPeers(peers, options.recoveryPriority);
  const roomy = eligible.filter(row => !row.tight);
  const pool = roomy.length ? roomy : eligible;
  const result = pickWithinTier(pool, options);
  if (tier === 'secondary' && enabled.some(row => row.tier === 'primary')) {
    return { picked: result.picked, why: 'secondaryFallback' };
  }
  if (tier === 'fallback' && enabled.some(row => row.tier !== 'fallback')) {
    return { picked: result.picked, why: result.picked.payAsYouGo ? 'paygFallback' : 'tierFallback' };
  }
  return result;
}

export function pickModelGroupCandidate(
  route: ModelGroupRoute,
  facts: readonly ModelGroupCandidateFacts[],
  options: {
    now: number;
    lastPickedKey?: string | null;
    lastPickedRowKey?: string | null;
    lastPickedSources?: ReadonlyMap<string, string>;
    lastPickedChannels?: ReadonlyMap<string, string>;
    preservesContext?: (candidate: ModelGroupRoute['candidates'][number]) => boolean;
    needsImage?: boolean;
    context?: ModelGroupResolveRequest['context'];
    weightCounters?: ReadonlyMap<string, number>;
    usageProfile?: AutoUsageProfileSnapshot | null;
    keepKey?: string | null;
    recoveryPriority?: (candidate: AutoRowInput['candidate']) => number;
  },
): ModelGroupPick {
  const { now } = options;
  const rows = route.candidates.map((candidate, index) => {
    const fact = facts[index];
    const state = fact?.windows ? quotaWindowsScheduleState(fact.windows, now) : null;
    const outerUsesHeadroom = route.strategy === 'headroom';
    const innerUsesHeadroom = candidate.via?.strategy === 'headroom';
    const usesHeadroom = outerUsesHeadroom || innerUsesHeadroom;
    const headroom = usesHeadroom || !state?.quota ? modelGroupHeadroom(fact?.windows ?? null, now) : null;
    const remaining = fact?.inner ? fact.inner.headroom : headroom?.left ?? null;
    const quota = headroom?.window ?? state?.quota ?? null;
    const running = typeof fact?.running === 'number' && Number.isFinite(fact.running) && fact.running > 0
      ? Math.floor(fact.running)
      : 0;
    const payAsYouGo = fact?.payAsYouGo === true && quota === null && !fact?.inner;
    const innerTier = candidate.tier ?? DEFAULT_MODEL_GROUP_TIER;
    const outerTier = (candidate.via ?? candidate).tier ?? DEFAULT_MODEL_GROUP_TIER;
    const reservePercent = candidateReservePercent(route, candidate);
    const reserveCheck = quotaBelowReserve(fact?.windows, fact?.inner, reservePercent, now);
    const coolingUntilMs = typeof fact?.coolingUntilMs === 'number' && Number.isFinite(fact.coolingUntilMs) && fact.coolingUntilMs > now
      ? fact.coolingUntilMs
      : null;
    return {
      candidate, index, key: modelGroupCandidateKey(candidate),
      preservesContext: options.preservesContext?.(candidate) ?? false,
      noVision: false,
      usable: !candidate.off && fact?.available === true,
      cooling: coolingUntilMs !== null,
      coolingUntilMs,
      sameAccountFailoverInactive: false,
      sameAccountFailoverFor: fact?.sameAccountFailoverFor,
      limited: fact?.inner ? fact.inner.limited : state?.limited ?? false,
      limitedUntilMs: fact?.inner ? (fact.inner.limitedUntilMs ?? null) : state?.resetAtMs ?? null,
      belowReserve: reserveCheck.hit,
      reservePercent,
      reserveQuota: reserveCheck.quota,
      tight: fact?.inner ? fact.inner.fiveHourTight : fiveHourTightFor({
        running, fiveHourLeft: state?.fiveHourLeft, fiveHourTight: state?.fiveHourTight,
      }),
      urgency: fact?.inner ? fact.inner.urgency : state?.urgency ?? null,
      quota,
      headroom: outerUsesHeadroom ? remaining : null,
      weight: modelGroupWeight(candidate.via ? candidate.via.weight : candidate.weight),
      group: candidate.via?.key ?? null,
      innerHeadroom: innerUsesHeadroom ? remaining : null,
      payAsYouGo,
      credits: fact?.credits === true && candidate.allowCredits === true,
      creditsExcluded: fact?.credits === true && candidate.allowCredits !== true,
      innerTier,
      outerTier,
      tier: outerTier,
      running,
      qualityPenalty: fact?.qualityPenalty ?? 0,
      taskFit: (options.context?.taskEffort && options.context.effort && fact?.effort === options.context.effort ? 0.10 : 0)
        + (options.context?.fastMode && fact?.fastMode === options.context.fastMode ? 0.10 : 0),
    };
  });
  const anyVision = !!options.needsImage && rows.some(row =>
    row.usable && !row.belowReserve && (!row.limited || row.credits) && facts[row.index]?.acceptsImage === true);
  const healthyLocalKeys = new Set(
    rows
      .filter((row) => row.usable && !row.cooling && !row.limited && !row.belowReserve
        && !row.sameAccountFailoverFor?.length && (!anyVision || facts[row.index]?.acceptsImage === true))
      .map((row) => row.key),
  );
  for (const row of rows) {
    if (!row.sameAccountFailoverFor?.length) continue;
    if (row.sameAccountFailoverFor.some((coveredKey) => healthyLocalKeys.has(coveredKey))) {
      row.sameAccountFailoverInactive = true;
      row.usable = false;
    }
  }
  if (anyVision) {
    for (const row of rows) {
      if (facts[row.index]?.acceptsImage === true) continue;
      row.noVision = true;
      row.usable = false;
    }
  }
  const benched = new Set<number>();
  const channels = new Map<string, (typeof rows)[number][]>();
  for (const row of rows) {
    if (!route.parent && !row.candidate.via) continue;
    const key = modelGroupChannelSourceKey(row.candidate);
    channels.set(key, [...(channels.get(key) ?? []), row]);
  }
  for (const members of channels.values()) {
    if (members.length < 2) continue;
    const strategy = members[0].candidate.via?.strategy ?? route.strategy;
    const sourceFirst = strategy === 'weighted' || strategy === 'rotate' || strategy === 'drain';
    const channelStrategy = sourceFirst ? 'drain' : strategy;
    const channelRoute: ModelGroupRoute = {
      id: route.id, name: route.name, strategy: channelStrategy,
      candidates: members.map(({ candidate: { via, ...candidate }, reservePercent, sameAccountFailoverInactive }) => {
        void via;
        return { ...candidate, reservePercent, ...(sameAccountFailoverInactive ? { off: true } : {}) };
      }),
    };
    const picked = pickModelGroupCandidate(channelRoute, members.map(({ index }) => facts[index]), {
      ...options,
      lastPickedRowKey: undefined,
      lastPickedKey: sourceFirst ? undefined : options.lastPickedChannels
        ? options.lastPickedChannels.get(modelGroupChannelSourceKey(members[0].candidate))
        : options.lastPickedKey,
    });
    const fallback = members.findIndex((row) => !row.candidate.off);
    const kept = picked.index ?? picked.creditsExcludedIndices?.[0] ?? (fallback >= 0 ? fallback : 0);
    for (const [index, row] of members.entries()) if (index !== kept) benched.add(row.index);
  }
  const channelBenched = new Set(benched);
  const innerWhy = new Map<string, ModelGroupTraceWhy>();
  const innerWeightSteps = new Map<string, RouteWeightStep>();
  const groupRep = new Map<string, (typeof rows)[number]>();
  const groupSize = new Map<string, number>();
  const groups = new Map<string, (typeof rows)[number][]>();
  for (const row of rows) if (row.group) groups.set(row.group, [...(groups.get(row.group) ?? []), row]);
  for (const [group, members] of groups) {
    const representatives = members.filter((row) => !channelBenched.has(row.index));
    const inUsable = representatives.filter((row) => row.usable);
    const inReady = inUsable.filter((row) => !row.limited && !row.belowReserve);
    const inHealthyReady = inReady.filter((row) => !row.cooling);
    const inCredited = inUsable.filter((row) => row.limited && !row.belowReserve && row.credits);
    const inHealthyCredited = inCredited.filter((row) => !row.cooling);
    groupSize.set(group, inUsable.length);
    const available = inHealthyReady.length > 0
      ? inHealthyReady
      : inHealthyCredited.length > 0
        ? inHealthyCredited
        : inReady.length > 0
          ? inReady
          : inCredited;
    if (available.length === 0) continue;
    const strategy = members[0].candidate.via!.strategy;
    const previous = members.find((row) => row.key === options.lastPickedKey);
    const previousSource = options.lastPickedSources ? options.lastPickedSources.get(group)
      : previous ? modelGroupSourceKey(previous.candidate) : undefined;
    const inPool = strategy === 'expiring' ? available : preferRecoveryPeers(available, options.recoveryPriority);
    let winner = inPool[0];
    let reason: ModelGroupTraceWhy = strategy;
    if (strategy === 'expiring') {
      const innerPool = inPool.map((row) => ({ ...row, tier: row.innerTier }));
      const innerEnabled = representatives.filter((row) => !row.candidate.off).map((row) => ({ ...row, tier: row.innerTier }));
      const lastRepresentative = inPool.find((row) => modelGroupSourceKey(row.candidate) === previousSource);
      const auto = pickAutoCandidate(innerPool, innerEnabled, { ...options, lastPickedKey: lastRepresentative?.key });
      winner = inPool.find((row) => row.index === auto.picked.index) ?? inPool[0];
      reason = auto.why;
    } else {
      const innerKey = (row: (typeof rows)[number]) => JSON.stringify([group, modelGroupSourceKey(row.candidate)]);
      const result = pickRouteMember(representatives.map((row) => {
        const cost = costOf(facts[row.index]);
        return {
          key: innerKey(row), usable: inPool.includes(row), paused: false, running: row.running,
          limit: Number.POSITIVE_INFINITY, weight: modelGroupWeight(row.candidate.weight),
          urgency: row.urgency, fiveHourTight: row.tight, headroom: row.innerHeadroom,
          cost: Number.isFinite(cost) ? cost : null,
        };
      }), strategy, { lastPicked: previousSource ? JSON.stringify([group, previousSource]) : null, weightCounters: options.weightCounters });
      winner = inPool.find((row) => innerKey(row) === result.key) ?? inPool[0];
      const keep = options.keepKey ? inPool.find((row) => row.key === options.keepKey) : undefined;
      if (keep && keep !== winner && keepsCurrent(
        strategy, { index: keep.index, headroom: keep.innerHeadroom },
        { index: winner.index, headroom: winner.innerHeadroom }, facts,
      )) winner = keep;
      if (result.weightStep && innerKey(winner) === result.key) innerWeightSteps.set(group, result.weightStep);
      if (result.plain) reason = 'order';
    }
    innerWhy.set(group, reason);
    groupRep.set(group, winner);
    for (const row of members) if (row !== winner) benched.add(row.index);
  }
  const entryKey = (row: (typeof rows)[number]) => modelGroupCandidateRowKey(row.candidate, route);
  const lastRow = options.lastPickedKey ? rows.find((row) => row.key === options.lastPickedKey) : undefined;
  const outerLast = options.lastPickedRowKey ?? (lastRow ? entryKey(lastRow) : options.lastPickedKey ?? null);
  const enabledOuter = rows.filter((row) => !row.candidate.off && !benched.has(row.index));
  const usable = rows.filter((row) => row.usable && !benched.has(row.index));
  const ready = usable.filter((row) => !row.limited && !row.belowReserve);
  const current = options.keepKey ? rows.find((row) => row.key === options.keepKey) : undefined;
  type Row = (typeof rows)[number];
  const pickAmong = (available: readonly Row[]): { picked: Row; why: ModelGroupTraceWhy; weightStep?: RouteWeightStep } => {
    const pool = route.strategy === 'expiring' ? available : preferRecoveryPeers(available, options.recoveryPriority);
    if (route.strategy === 'expiring') {
      const auto = pickAutoCandidate(pool, enabledOuter, {
        now,
        lastPickedKey: pool.find((row) => entryKey(row) === outerLast)?.key,
        usageProfile: options.usageProfile,
        keepKey: options.keepKey,
        recoveryPriority: options.recoveryPriority,
      });
      return { picked: auto.picked, why: usable.length === 1 ? 'only' : auto.why };
    }
    const keep = current ? pool.find((row) => entryKey(row) === entryKey(current)) : undefined;
    const entries = rows.filter((row) => !benched.has(row.index)
      && (!row.group || innerWhy.has(row.group)
        || row === (pool.find((member) => member.group === row.group) ?? groups.get(row.group)!.find((member) => !benched.has(member.index)))));
    const result = pickRouteMember(entries.map((row) => {
      const cost = costOf(facts[row.index]);
      return {
        key: entryKey(row), usable: pool.includes(row), paused: false, running: row.running,
        limit: Number.POSITIVE_INFINITY, weight: row.weight,
        urgency: row.urgency, fiveHourTight: row.tight, headroom: row.headroom,
        cost: Number.isFinite(cost) ? cost : null,
      };
    }), route.strategy, { lastPicked: outerLast, weightCounters: options.weightCounters });
    let chosen = pool.find((row) => entryKey(row) === result.key) ?? pool[0];
    let step = result.weightStep;
    if (keep && keep !== chosen && keepsCurrent(route.strategy, keep, chosen, facts)) {
      chosen = keep;
      step = undefined;
    }
    let strategyWhy: ModelGroupTraceWhy = route.strategy;
    if (result.plain) strategyWhy = 'order';
    else if (route.strategy === 'drain' && entryKey(chosen) !== outerLast && entries.some((row) => entryKey(row) === outerLast)) {
      strategyWhy = 'drainNext';
    }
    let chosenWhy: ModelGroupTraceWhy = usable.length === 1 ? 'only' : strategyWhy;
    if (chosenWhy === 'cheapest') {
      const cost = costOf(facts[chosen.index]);
      chosenWhy = cost === 0 && facts[chosen.index]?.windows ? 'cheapestFree' : Number.isFinite(cost) ? 'cheapest' : 'order';
    }
    return { picked: chosen, why: chosenWhy, ...(step ? { weightStep: step } : {}) };
  };

  let picked: Row | null = null;
  let why: ModelGroupTraceWhy = 'only';
  let weightStep: RouteWeightStep | undefined;
  let creditsExcludedIndices: number[] | undefined;
  const healthyReady = ready.filter((row) => !row.cooling);
  const coolingReady = ready.filter((row) => row.cooling);
  const credited = usable.filter((row) => row.limited && !row.belowReserve && row.credits);
  const healthyCredited = credited.filter((row) => !row.cooling);
  const coolingCredited = credited.filter((row) => row.cooling);
  if (healthyReady.length > 0) {
    ({ picked, why, weightStep } = pickAmong(healthyReady));
  } else if (healthyCredited.length > 0) {
    ({ picked, weightStep } = pickAmong(healthyCredited));
    why = 'creditsFallback';
  } else if (coolingReady.length > 0) {
    const earliest = coolingReady.reduce((best, row) =>
      (row.coolingUntilMs ?? Number.POSITIVE_INFINITY) < (best.coolingUntilMs ?? Number.POSITIVE_INFINITY) ? row : best);
    const soonestPool = coolingReady.filter((row) => row.coolingUntilMs === earliest.coolingUntilMs);
    ({ picked, why, weightStep } = pickAmong(soonestPool));
  } else if (coolingCredited.length > 0) {
    const earliest = coolingCredited.reduce((best, row) =>
      (row.coolingUntilMs ?? Number.POSITIVE_INFINITY) < (best.coolingUntilMs ?? Number.POSITIVE_INFINITY) ? row : best);
    const soonestPool = coolingCredited.filter((row) => row.coolingUntilMs === earliest.coolingUntilMs);
    ({ picked, weightStep } = pickAmong(soonestPool));
    why = 'creditsFallback';
  } else {
    const recovering = usable.filter((row) => !row.belowReserve && !row.creditsExcluded && facts[row.index]?.excludeLimitedFallback !== true);
    if (recovering.length > 0) {
      picked = recovering.reduce((best, row) =>
        (row.limitedUntilMs ?? Number.POSITIVE_INFINITY) < (best.limitedUntilMs ?? Number.POSITIVE_INFINITY) ? row : best);
      why = usable.length === 1 ? 'only' : 'soonest';
    } else {
      const excluded = usable.filter((row) => row.limited && !row.belowReserve && row.creditsExcluded);
      if (excluded.length > 0) creditsExcludedIndices = excluded.map((row) => row.index);
    }
  }

  if (picked?.group && why === 'only' && (groupSize.get(picked.group) ?? 0) > 1) why = innerWhy.get(picked.group) ?? why;

  const trace = rows.map((row): ModelGroupTraceEntry => {
    const fact = facts[row.index];
    const base = {
      agentKind: row.candidate.agentKind, providerId: row.candidate.providerId, model: row.candidate.model,
      ...(row.candidate.agentDeviceId ? { agentDeviceId: row.candidate.agentDeviceId } : {}),
      ...(row.candidate.accountId ? { accountId: row.candidate.accountId } : {}),
      modelName: fact?.modelName || row.candidate.model, sourceName: fact?.sourceName || row.candidate.providerId,
      quota: row.belowReserve ? (row.reserveQuota ?? row.quota) : row.quota,
    };
    if (row === picked) return { ...base, state: 'picked', why, ...(row.limited ? { limitedUntilMs: row.limitedUntilMs } : {}) };
    if (row.candidate.off) return { ...base, state: 'skipped', why: 'off' };
    if (row.sameAccountFailoverInactive) return { ...base, state: 'standby', why: 'standby' };
    if (fact?.available !== true) return { ...base, state: 'skipped', why: 'unavailable' };
    if (row.noVision) return { ...base, state: 'skipped', why: 'noVision' };
    if (row.limited) {
      return {
        ...base,
        state: 'skipped',
        why: 'limited',
        limitedUntilMs: row.limitedUntilMs,
        ...(row.belowReserve ? { reservePercent: row.reservePercent } : {}),
      };
    }
    if (row.belowReserve) return { ...base, state: 'skipped', why: 'belowReserve', reservePercent: row.reservePercent };
    const isBenchedMember = !!row.group && benched.has(row.index);
    const effectiveStrategy = isBenchedMember ? row.candidate.via!.strategy : route.strategy;
    const reserveRank = (reason: ModelGroupTraceWhy): number => (
      reason === 'paygReserve' || reason === 'tierReserve' ? 2
        : reason === 'secondaryReserve' ? 1
          : 0
    );
    const standbyReasonFor = (
      entry: (typeof rows)[number],
      peers: readonly (typeof rows)[number][],
      tierOf: (item: (typeof rows)[number]) => ModelGroupTier,
    ): { state: 'standby' | 'skipped'; why: ModelGroupTraceWhy } => {
      const rowTier = tierOf(entry);
      if (rowTier === 'fallback' && peers.some((other) => tierOf(other) !== 'fallback')) {
        return { state: 'standby', why: entry.payAsYouGo ? 'paygReserve' : 'tierReserve' };
      }
      if (rowTier === 'secondary' && peers.some((other) => tierOf(other) === 'primary')) {
        return { state: 'standby', why: 'secondaryReserve' };
      }
      if (entry.tight && peers.some((other) => !other.tight && tierOf(other) === rowTier)) {
        return { state: 'skipped', why: 'tight' };
      }
      return { state: 'standby', why: 'standby' };
    };
    const innerOutcome = effectiveStrategy === 'expiring'
      ? standbyReasonFor(
        row,
        isBenchedMember ? groups.get(row.group!)!.filter((other) => other.usable && !other.limited && !other.belowReserve) : ready,
        (entry) => (isBenchedMember ? entry.innerTier : entry.outerTier),
      )
      : { state: 'standby' as const, why: 'standby' as ModelGroupTraceWhy };
    if (isBenchedMember && innerOutcome.state === 'standby' && route.strategy === 'expiring') {
      const rep = groupRep.get(row.group!);
      if (rep && rep !== picked) {
        const repOuter = standbyReasonFor(rep, ready, (entry) => entry.outerTier);
        if (repOuter.state === 'standby' && reserveRank(repOuter.why) > reserveRank(innerOutcome.why)) {
          const inheritedWhy: ModelGroupTraceWhy = repOuter.why === 'paygReserve' && !row.payAsYouGo ? 'tierReserve' : repOuter.why;
          return { ...base, state: 'standby', why: inheritedWhy };
        }
      }
    }
    if (effectiveStrategy === 'expiring') return { ...base, ...innerOutcome };
    return { ...base, state: 'standby', why: 'standby' };
  });
  return {
    index: picked?.index ?? null,
    trace,
    ...(creditsExcludedIndices ? { creditsExcludedIndices } : {}),
    ...(options.needsImage ? { image: anyVision ? 'applied' as const : 'fallback' as const } : {}),
    ...(weightStep ? { weightStep } : {}),
    ...(picked?.group && innerWeightSteps.has(picked.group) ? { innerWeightStep: innerWeightSteps.get(picked.group) } : {}),
  };
}
