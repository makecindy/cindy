import type {
  ModelGroupRoute,
  ModelGroupTier,
  ModelGroupTraceEntry,
  ModelGroupTraceQuota,
  ModelGroupTraceWhy,
} from '../../shared/modelGroups.js';
import {
  DEFAULT_MODEL_GROUP_TIER,
  modelGroupCandidateKey,
  modelGroupCandidateRowKey,
  modelGroupWeight,
} from '../../shared/modelGroups.js';
import { pickRouteMember, PROVIDER_GROUP_SIMILAR_URGENCY, type RouteWeightStep } from '../provider-group/scheduler.js';
import { FIVE_HOURS_MS, quotaWindowsScheduleState } from '../provider-group/usage.js';
import {
  autoUsageCandidateWeight,
  effectiveRemainingTimeFactor,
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
  running?: number;
  effort?: string;
  fastMode?: true | 'ultrafast';
}

export interface ModelGroupPick {
  index: number | null;
  trace: ModelGroupTraceEntry[];
  creditsExcludedIndices?: number[];
  image?: 'applied' | 'fallback';
  weightStep?: RouteWeightStep;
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
  candidate: { via?: { reservePercent?: number } },
): number {
  return Math.max(route.reservePercent ?? 0, candidate.via?.reservePercent ?? 0);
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

const AUTO_EXPIRING_SURPLUS_URGENCY = 2.0;
const AUTO_UNKNOWN_QUOTA_SCORE = 0.78;
const AUTO_USAGE_MAX_BONUS = 0.45;
const AUTO_USAGE_FULL_CONFIDENCE = 2.5;
const AUTO_RUNNING_PENALTY = 0.30;
const AUTO_SOFT_ROTATE_GAP = 0.06;
const AUTO_KEEP_QUOTA_GAP = 0.25;
const KEEP_HEADROOM_GAP = 20;

interface AutoRowInput {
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
}

function nextAutoCandidate<T extends { row: AutoRowInput }>(band: readonly T[], lastPickedKey?: string | null): T {
  const previous = band.findIndex(({ row }) => row.key === lastPickedKey);
  return band[(previous + 1) % band.length];
}

function pickWithinTier<T extends AutoRowInput>(
  pool: readonly T[],
  options: {
    now: number;
    lastPickedKey?: string | null;
    usageProfile?: AutoUsageProfileSnapshot | null;
    keepKey?: string | null;
    keep?: T;
  },
): { picked: T; why: ModelGroupTraceWhy } {
  const { now, lastPickedKey, usageProfile, keep } = options;
  const enriched = pool.map((row) => {
    const timeFactor = row.urgency !== null
      ? effectiveRemainingTimeFactor(usageProfile, now, row.quota?.resetAtMs ?? null)
      : 1;
    const effectiveUrgency = row.urgency !== null ? row.urgency / timeFactor : null;
    const isExpiringSurplus = effectiveUrgency !== null && effectiveUrgency >= AUTO_EXPIRING_SURPLUS_URGENCY;
    const usageWeight = autoUsageCandidateWeight(usageProfile, row.candidate);
    return { row, effectiveUrgency, isExpiringSurplus, usageWeight };
  });

  const expiring = enriched.filter((item) => item.isExpiringSurplus);
  if (expiring.length > 0) {
    const topUrgency = Math.max(...expiring.map((item) => item.effectiveUrgency!));
    const band = expiring.filter((item) => item.effectiveUrgency! >= topUrgency * PROVIDER_GROUP_SIMILAR_URGENCY);
    const byUrgency = [...band].sort((a, b) => b.effectiveUrgency! - a.effectiveUrgency! || a.row.index - b.row.index)[0];
    if (options.keepKey) {
      const kept = band.find((item) => item.row === keep);
      return { picked: (kept ?? byUrgency).row, why: 'expiring' };
    }
    const minRunning = Math.min(...band.map((item) => item.row.running));
    const idleBand = band.filter((item) => item.row.running === minRunning);

    const topUsage = Math.max(...idleBand.map((item) => item.usageWeight));
    const rotationBand = idleBand
      .filter((item) => topUsage - item.usageWeight <= 0.05)
      .sort((a, b) => b.effectiveUrgency! - a.effectiveUrgency! || a.row.index - b.row.index);
    const winner = nextAutoCandidate(rotationBand, lastPickedKey);
    let why: ModelGroupTraceWhy = 'expiring';
    if (byUrgency.row !== winner.row && byUrgency.row.running > winner.row.running) {
      why = 'lessBusy';
    } else if (
      idleBand.length > 1
      && winner.usageWeight >= 0.5
      && topUsage - byUrgency.usageWeight > 0.05
    ) {
      why = 'usageHabit';
    }
    return { picked: winner.row, why };
  }

  const totalUsageWeight = enriched.reduce((sum, item) => sum + item.usageWeight, 0);
  const confidence = totalUsageWeight > 0 ? Math.min(1, totalUsageWeight / AUTO_USAGE_FULL_CONFIDENCE) : 0;
  const scored = enriched.map((item) => {
    const quotaScore = item.effectiveUrgency !== null
      ? item.effectiveUrgency <= 1.0
        ? Math.max(0.05, item.effectiveUrgency)
        : 1.0 + Math.min(1.0, item.effectiveUrgency - 1.0) * 0.12
      : AUTO_UNKNOWN_QUOTA_SCORE;
    const usageShare = totalUsageWeight > 0 ? item.usageWeight / totalUsageWeight : 0;
    const usageBonus = AUTO_USAGE_MAX_BONUS * confidence * usageShare;
    const busyPenalty = item.row.running * AUTO_RUNNING_PENALTY;
    const baseScore = quotaScore + usageBonus;
    const totalScore = baseScore - busyPenalty;
    return { ...item, quotaScore, usageBonus, busyPenalty, baseScore, totalScore };
  });

  if (options.keepKey) {
    const best = scored.reduce((top, item) => item.quotaScore > top.quotaScore ? item : top);
    const kept = scored.find((item) => item.row === keep);
    const winner = kept && best.quotaScore - kept.quotaScore <= AUTO_KEEP_QUOTA_GAP ? kept : best;
    return { picked: winner.row, why: winner.effectiveUrgency === null ? 'autoBalance' : 'expiring' };
  }

  const sorted = [...scored].sort((a, b) => b.totalScore - a.totalScore || a.row.index - b.row.index);
  const [leader] = sorted;
  const rotationBand = sorted.filter((item) => leader.totalScore - item.totalScore <= AUTO_SOFT_ROTATE_GAP
    && item.row.running <= leader.row.running);
  const winner = nextAutoCandidate(rotationBand, lastPickedKey);
  const rotated = winner !== leader;
  const bestWithoutBusy = scored.reduce((top, cur) => (cur.baseScore > top.baseScore ? cur : top));
  const bestWithoutUsage = scored.reduce((top, cur) =>
    (cur.quotaScore - cur.busyPenalty) > (top.quotaScore - top.busyPenalty) ? cur : top);
  const secondUsageBonus = Math.max(0, ...scored.filter((item) => item !== winner).map((item) => item.usageBonus));

  let why: ModelGroupTraceWhy;
  if (bestWithoutBusy !== winner && bestWithoutBusy.row.running > winner.row.running) {
    why = 'lessBusy';
  } else if (
    winner.usageBonus >= 0.08
    && (bestWithoutUsage !== winner || winner.usageBonus >= secondUsageBonus + 0.05)
  ) {
    why = 'usageHabit';
  } else if (
    rotated
    || (winner.effectiveUrgency === null && scored.some((item) => item.effectiveUrgency !== null && item.effectiveUrgency < AUTO_UNKNOWN_QUOTA_SCORE))
  ) {
    why = 'autoBalance';
  } else if (scored.every((item) => item.effectiveUrgency === null) && totalUsageWeight === 0) {
    why = 'order';
  } else if (winner.effectiveUrgency === null) {
    why = 'autoBalance';
  } else {
    why = 'expiring';
  }
  return { picked: winner.row, why };
}

function pickTightPool<T extends AutoRowInput>(
  pool: readonly T[],
  options: { keepKey?: string | null; keep?: T },
): { picked: T; why: ModelGroupTraceWhy } {
  if (options.keep && pool.includes(options.keep)) return { picked: options.keep, why: 'autoBalance' };
  const scored = pool.map((row) => ({
    row,
    urgency: row.urgency ?? AUTO_UNKNOWN_QUOTA_SCORE,
  }));
  const best = scored.reduce((top, cur) => {
    if (!options.keepKey && cur.row.running !== top.row.running) {
      return cur.row.running < top.row.running ? cur : top;
    }
    return cur.urgency > top.urgency ? cur : top;
  });
  const why: ModelGroupTraceWhy = best.row.urgency !== null ? 'expiring' : 'autoBalance';
  return { picked: best.row, why };
}

function pickAutoCandidate<T extends AutoRowInput>(
  ready: readonly T[],
  enabled: readonly T[],
  options: {
    now: number;
    lastPickedKey?: string | null;
    usageProfile?: AutoUsageProfileSnapshot | null;
    keepKey?: string | null;
  },
): { picked: T; why: ModelGroupTraceWhy } {
  const { now, lastPickedKey, usageProfile } = options;
  const keep = options.keepKey ? ready.find((row) => row.key === options.keepKey) : undefined;
  const primary = ready.filter((row) => row.tier === 'primary');
  const secondary = ready.filter((row) => row.tier === 'secondary');
  const fallback = ready.filter((row) => row.tier === 'fallback');

  const primaryRoomy = primary.filter((row) => !row.tight);
  const secondaryRoomy = secondary.filter((row) => !row.tight);
  const fallbackRoomy = fallback.filter((row) => !row.tight);

  if (primaryRoomy.length > 0) {
    return pickWithinTier(primaryRoomy, { now, lastPickedKey, usageProfile, keepKey: options.keepKey, keep });
  }
  if (secondaryRoomy.length > 0) {
    const result = pickWithinTier(secondaryRoomy, { now, lastPickedKey, usageProfile, keepKey: options.keepKey, keep });
    const hadPrimary = enabled.some((row) => row.tier === 'primary');
    return hadPrimary ? { picked: result.picked, why: 'secondaryFallback' } : result;
  }
  if (primary.length > 0) {
    return pickTightPool(primary, { keepKey: options.keepKey, keep });
  }
  if (secondary.length > 0) {
    const result = pickTightPool(secondary, { keepKey: options.keepKey, keep });
    const hadPrimary = enabled.some((row) => row.tier === 'primary');
    return hadPrimary ? { picked: result.picked, why: 'secondaryFallback' } : result;
  }
  const hadHigherTier = enabled.some((row) => row.tier !== 'fallback');
  if (fallbackRoomy.length > 0) {
    const result = pickWithinTier(fallbackRoomy, { now, lastPickedKey, usageProfile, keepKey: options.keepKey, keep });
    if (!hadHigherTier) return result;
    return { picked: result.picked, why: result.picked.payAsYouGo ? 'paygFallback' : 'tierFallback' };
  }
  const result = pickTightPool(fallback, { keepKey: options.keepKey, keep });
  if (!hadHigherTier) return result;
  return { picked: result.picked, why: result.picked.payAsYouGo ? 'paygFallback' : 'tierFallback' };
}

export function pickModelGroupCandidate(
  route: ModelGroupRoute,
  facts: readonly ModelGroupCandidateFacts[],
  options: {
    now: number;
    lastPickedKey?: string | null;
    lastPickedRowKey?: string | null;
    needsImage?: boolean;
    weightCounters?: ReadonlyMap<string, number>;
    usageProfile?: AutoUsageProfileSnapshot | null;
    keepKey?: string | null;
  },
): ModelGroupPick {
  const { now } = options;
  const anyVision = !!options.needsImage && route.candidates.some((candidate, index) =>
    !candidate.off && facts[index]?.available === true && facts[index]?.acceptsImage === true);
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
    return {
      candidate, index, key: modelGroupCandidateKey(candidate),
      noVision: anyVision && fact?.acceptsImage !== true,
      usable: !candidate.off && fact?.available === true && !(anyVision && fact?.acceptsImage !== true),
      limited: fact?.inner ? fact.inner.limited : state?.limited ?? false,
      limitedUntilMs: fact?.inner ? (fact.inner.limitedUntilMs ?? null) : state?.resetAtMs ?? null,
      belowReserve: reserveCheck.hit,
      reservePercent,
      reserveQuota: reserveCheck.quota,
      tight: fact?.inner ? fact.inner.fiveHourTight : state?.fiveHourTight ?? false,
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
    };
  });
  const benched = new Set<number>();
  const innerWhy = new Map<string, ModelGroupTraceWhy>();
  const groupRep = new Map<string, (typeof rows)[number]>();
  const groupSize = new Map<string, number>();
  const groups = new Map<string, (typeof rows)[number][]>();
  for (const row of rows) if (row.group) groups.set(row.group, [...(groups.get(row.group) ?? []), row]);
  for (const [group, members] of groups) {
    const inUsable = members.filter((row) => row.usable);
    const inReady = inUsable.filter((row) => !row.limited && !row.belowReserve);
    groupSize.set(group, inUsable.length);
    const inPool = inReady.length > 0 ? inReady : inUsable.filter((row) => row.limited && !row.belowReserve && row.credits);
    if (inPool.length === 0) continue;
    const strategy = members[0].candidate.via!.strategy;
    let winner = inPool[0];
    let reason: ModelGroupTraceWhy = strategy;
    if (strategy === 'expiring') {
      const innerPool = inPool.map((row) => ({ ...row, tier: row.innerTier }));
      const innerEnabled = members.filter((row) => !row.candidate.off).map((row) => ({ ...row, tier: row.innerTier }));
      const auto = pickAutoCandidate(innerPool, innerEnabled, { now, lastPickedKey: options.lastPickedKey, usageProfile: options.usageProfile, keepKey: options.keepKey });
      winner = inPool.find((row) => row.index === auto.picked.index) ?? inPool[0];
      reason = auto.why;
    } else {
      const result = pickRouteMember(members.map((row) => {
        const cost = costOf(facts[row.index]);
        return {
          key: row.key, usable: inPool.includes(row), paused: false, running: row.running,
          limit: Number.POSITIVE_INFINITY, weight: modelGroupWeight(row.candidate.weight),
          urgency: row.urgency, fiveHourTight: row.tight, headroom: row.innerHeadroom,
          cost: Number.isFinite(cost) ? cost : null,
        };
      }), strategy, { lastPicked: options.lastPickedKey ?? null });
      winner = inPool.find((row) => row.key === result.key) ?? inPool[0];
      const keep = options.keepKey ? inPool.find((row) => row.key === options.keepKey) : undefined;
      if (keep && keep !== winner && keepsCurrent(
        strategy, { index: keep.index, headroom: keep.innerHeadroom },
        { index: winner.index, headroom: winner.innerHeadroom }, facts,
      )) winner = keep;
      if (result.plain) reason = 'order';
    }
    innerWhy.set(group, reason);
    groupRep.set(group, winner);
    for (const row of members) if (row !== winner) benched.add(row.index);
  }
  const entryKey = (row: (typeof rows)[number]) => modelGroupCandidateRowKey(row.candidate);
  const lastRow = options.lastPickedKey ? rows.find((row) => row.key === options.lastPickedKey) : undefined;
  const outerLast = options.lastPickedRowKey ?? (lastRow ? entryKey(lastRow) : options.lastPickedKey ?? null);
  const enabledOuter = rows.filter((row) => !row.candidate.off && !benched.has(row.index));
  const usable = rows.filter((row) => row.usable && !benched.has(row.index));
  const ready = usable.filter((row) => !row.limited && !row.belowReserve);
  const current = options.keepKey ? rows.find((row) => row.key === options.keepKey) : undefined;
  type Row = (typeof rows)[number];
  const pickAmong = (pool: readonly Row[]): { picked: Row; why: ModelGroupTraceWhy; weightStep?: RouteWeightStep } => {
    const keep = current ? pool.find((row) => entryKey(row) === entryKey(current)) : undefined;
    if (route.strategy === 'expiring') {
      const auto = pickAutoCandidate(pool, enabledOuter, {
        now,
        lastPickedKey: pool.find((row) => entryKey(row) === outerLast)?.key,
        usageProfile: options.usageProfile,
        keepKey: keep?.key ?? options.keepKey,
      });
      return { picked: auto.picked, why: usable.length === 1 ? 'only' : auto.why };
    }
    const entries = rows.filter((row) => !benched.has(row.index)
      && (!row.group || innerWhy.has(row.group)
        || row === (pool.find((member) => member.group === row.group) ?? groups.get(row.group)![0])));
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
  const credited = ready.length === 0 ? usable.filter((row) => row.limited && !row.belowReserve && row.credits) : [];
  if (ready.length > 0) {
    ({ picked, why, weightStep } = pickAmong(ready));
  } else if (credited.length > 0) {
    ({ picked, weightStep } = pickAmong(credited));
    why = 'creditsFallback';
  } else {
    const recovering = usable.filter((row) => !row.belowReserve && !row.creditsExcluded);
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
      if (rowTier === 'secondary' && peers.some((other) => tierOf(other) === 'primary' && !other.tight)) {
        return { state: 'standby', why: 'secondaryReserve' };
      }
      if (entry.tight && peers.some((other) => !other.tight && (rowTier === 'fallback' || tierOf(other) !== 'fallback'))) {
        return { state: 'skipped', why: 'tight' };
      }
      if (rowTier === 'secondary' && peers.some((other) => tierOf(other) === 'primary')) {
        return { state: 'standby', why: 'secondaryReserve' };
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
  };
}
