/**
 * 模型组选路：一条路线里这次用哪个来源。纯函数，不读任何状态：「轮流」「用完再换」要的上一次选中、
 * 「按权重」的计数都由调用方传入；按权重这一步怎么改计数随结果返回，采用后由调用方记下。
 * 选法本身只有一份实现(provider-group/scheduler.ts 的 pickRouteMember，账号池与供应商组也用它)；这里只把候选的事实
 * 整理成它要的成员，并写出给用户看的选路说明。
 */
import type {
  ModelGroupRoute,
  ModelGroupTier,
  ModelGroupTraceEntry,
  ModelGroupTraceQuota,
  ModelGroupTraceWhy,
} from '../../shared/modelGroups.js';
import {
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

/** 一个候选此刻的事实，顺序与 route.candidates 一致。 */
/**
 * 内层(电脑组、几个账号的连接)按它自己的选法「下一个会接任务的」那台电脑或那个账号的额度事实(2026-11-26，dash 建议)：
 * 外层按它判断能不能用、快满没、急不急、余量，与内层实际会用的一致；只看本机那一份快照会和内层判断对不上。
 */
export interface ModelGroupInnerQuota {
  providerGroupMemberAvailable?: true;
  /** 内层一个能接的都没有，且不是因为都满载(满载只是忙，不算额度用完)。 */
  limited: boolean;
  /** 内层全员受限时最早的恢复时刻(Unix ms)，不知道为 null。 */
  limitedUntilMs?: number | null;
  urgency: number | null;
  fiveHourTight: boolean;
  headroom: number | null;
}

export interface ModelGroupCandidateFactsOptions {
  remoteInvocableOnly?: boolean;
  sshHostId?: string;
  cachedQuota?: boolean;
  /** 撞配额恢复/横幅提议时允许等待新额度并刷新陈旧的远端配额缓存。 */
  freshQuota?: boolean;
  /** Only this exact source may retain a merged alias while resuming its existing native thread. */
  continuingSourceKey?: string;
}

export interface ModelGroupCandidateFacts {
  /**
   * 供应商已连接、模型现在可为新任务选用、对应引擎已安装；不在本机的来源还要求那个位置此刻能选、
   * 模型在那里允许远程调用。
   */
  available: boolean;
  modelName: string;
  sourceName: string;
  /** 订阅额度窗口；读不到(API 密钥、尚未读到)为 null。 */
  windows: readonly ModelGroupTraceQuota[] | null;
  /** 来源背后是电脑组或几个账号时，内层下一个会接任务的那一个的额度事实；有它时选路按它判断。 */
  inner?: ModelGroupInnerQuota | null;
  /**
   * 「最省钱」用的标价：每百万输出 token 的美元价(人民币报价已折算)。订阅来源、没有标价时为 null。
   * 只在选法是 cheapest 时才读取，其余选法可省略。
   */
  price?: number | null;
  /** 这个模型能不能看图；读不到按不能。 */
  acceptsImage?: boolean;
  /** 模型上下文窗口大小(token)，用于任务中间切换时避免无意缩容。 */
  contextWindow?: number | null;
  /** 供应商类型(如 anthropic / openai / google)，用于估算提示缓存 TTL。 */
  providerType?: string | null;
  /** 本机按量付费来源（个人 API Key / 按量网关，非分享）：Auto 模式下默认归入兜底档，主力池健康时不误烧。 */
  payAsYouGo?: boolean;
  /** 来源的默认优先级档位（primary / secondary / fallback）；未传时按 payAsYouGo 推断（true → fallback，否则 primary）。 */
  defaultTier?: ModelGroupTier;
  /** 该来源当前正在运行的本机任务数（内存实时读，0 表示空闲）。 */
  running?: number;
  /** Route effort supported by this exact provider, model and harness. */
  effort?: string;
  /** The Fast mode the user asked for, when this exact provider, model and harness supports it. */
  fastMode?: true | 'ultrafast';
}

export interface ModelGroupPick {
  index: number | null;
  trace: ModelGroupTraceEntry[];
  /** 要求能看图时：applied = 只在能看图的来源里选了；fallback = 一个能看图的都没有，照常选。 */
  image?: 'applied' | 'fallback';
  /** 「按权重」这一步：采用这次结果时用 applyModelGroupWeightStep 记到当时的计数上。别的选法省略。 */
  weightStep?: RouteWeightStep;
}

/**
 * 剩余配额占比(0–100)与算出它的窗口：有比 5 小时长的窗口(周额度)就看它们，只有短窗口时看短窗口；几个窗口取最紧的那个。
 * 已过重置时刻的旧窗口不算；读不到为 null。
 */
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

/**
 * 任务中途重评：选法挑出了别的来源时，正在用的是否仍然留下。轮流、按权重、用完再换是分配新任务的方式，
 * 进行中的任务能用就不动；按顺序要回到用户排在前面的；最省钱与余量最多只在明显更好时才换。
 */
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

/** 还有配额的订阅不另外花钱；其余按标价，没有标价的排在有标价的后面。 */
function costOf(fact: ModelGroupCandidateFacts | undefined): number {
  if (fact?.windows) return 0;
  return typeof fact?.price === 'number' && Number.isFinite(fact.price) && fact.price >= 0
    ? fact.price
    : Number.POSITIVE_INFINITY;
}

/**
 * 剩余配额超出匀速消耗这么多(2.0 = 超出 2 倍，例如剩 50% 不足 1.75 天重置、或剩 30% 不足 24 小时重置)
 * 才判定为「真快过期有富余」，进入抢跑档优先消耗；刚重置不久的闲置个人号(1.0–1.5)留在主力池与平时常用源公平竞争。
 */
const AUTO_EXPIRING_SURPLUS_URGENCY = 2.0;
/** 同档内读不到配额的来源（如用户放入主力的共享/远端/无余额来源）的中性余量分。 */
const AUTO_UNKNOWN_QUOTA_SCORE = 0.78;
/** 近 14 天本机用量习惯在主力池里的最大加分。 */
const AUTO_USAGE_MAX_BONUS = 0.45;
/** 达到满置信度所需的近 14 天加权使用次数（约 2–3 次近期任务即满置信度）。 */
const AUTO_USAGE_FULL_CONFIDENCE = 2.5;
/** 每个正在运行的并发任务在主力池里的负载扣分。 */
const AUTO_RUNNING_PENALTY = 0.30;
/** 主力池候选与最高分的差在此范围内时，可以轮转分摊。 */
const AUTO_SOFT_ROTATE_GAP = 0.06;
/**
 * 任务中途重评时，正在用的来源余量分比最好的低不到这么多就留下(只比余量，不比用量习惯和并发：
 * 那两项是分散新任务用的，不是把进行中的任务挪走的理由)。
 */
const AUTO_KEEP_QUOTA_GAP = 0.25;
/** 「余量最多的先用」任务中途重评：别的来源剩余占比多出不到这么多(百分点)就留在正在用的来源上。 */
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

/** band 按优先级排列，从上次采用的位置接着选。 */
function nextAutoCandidate<T extends { row: AutoRowInput }>(band: readonly T[], lastPickedKey?: string | null): T {
  const previous = band.findIndex(({ row }) => row.key === lastPickedKey);
  return band[(previous + 1) % band.length];
}

/**
 * 同一优先级档位内的「自动」编排：
 * - Tier 1（快过期富余抢跑）：有效急迫度 >= 2.0× 的订阅优先消耗，同档按空闲并发 > 本机平时用量 > 软轮转。
 * - Tier 2（综合编排）：按「余量健康度 + 近 14 天本机用量习惯 - 并发负载」综合排序并在相近分数间软轮转。
 */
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

  // Tier 1：真有快过期富余的订阅 -> 优先消耗，避免额度作废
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

    // 只在并发相同、用量权重接近的候选之间轮转。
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

  // Tier 2：同档综合编排（余量健康度 + 近 14 天本机用量习惯 - 并发负载）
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

  // 中途重评用同一份额度分决定是否换以及由谁接手，避免并发或用量习惯选出没有额度优势的来源。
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

/**
 * 「自动（expiring）」选路核心（纯函数，无 IO）：
 * 1. 按三档优先级依次落点（用户可在路由里逐个来源调整，未调整时订阅与插件引擎默认主力、企业 BYOK 与分享默认备用、个人按量 API Key 默认兜底）：
 *    主力未 5h 快满 → 备用未 5h 快满 → 主力 5h 快满 → 备用 5h 快满 → 兜底未 5h 快满 → 兜底 5h 快满。
 * 2. 同一档位内按 `pickWithinTier`：快过期富余（>= 2.0× 含工作日/周末活跃修正）优先抢跑，其余按「余量健康度 + 近 14 天本机用量习惯 - 并发负载」综合排序并软轮转。
 */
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

  // 1. 主力（未 5h 快满）
  if (primaryRoomy.length > 0) {
    return pickWithinTier(primaryRoomy, { now, lastPickedKey, usageProfile, keepKey: options.keepKey, keep });
  }
  // 2. 备用（未 5h 快满）：主力全部不可用/满额/5h 快满时承接
  if (secondaryRoomy.length > 0) {
    const result = pickWithinTier(secondaryRoomy, { now, lastPickedKey, usageProfile, keepKey: options.keepKey, keep });
    const hadPrimary = enabled.some((row) => row.tier === 'primary');
    return hadPrimary ? { picked: result.picked, why: 'secondaryFallback' } : result;
  }
  // 3. 主力（5h 快满）：还没彻底用完，先顶着不轻易动兜底
  if (primary.length > 0) {
    return pickTightPool(primary, { keepKey: options.keepKey, keep });
  }
  // 4. 备用（5h 快满）
  if (secondary.length > 0) {
    const result = pickTightPool(secondary, { keepKey: options.keepKey, keep });
    const hadPrimary = enabled.some((row) => row.tier === 'primary');
    return hadPrimary ? { picked: result.picked, why: 'secondaryFallback' } : result;
  }
  // 5. 兜底（前两档全部不可用或配额用满）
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
    /** 上一次采用的候选(「轮流」「用完再换」「自动」软轮转用)。 */
    lastPickedKey?: string | null;
    /** 上次采用时的外层行，引用的成员后来移除也能保持行的位置。 */
    lastPickedRowKey?: string | null;
    needsImage?: boolean;
    /** 「按权重」上一次采用后的计数。 */
    weightCounters?: ReadonlyMap<string, number>;
    /** 「自动」模式用的近 14 天本机用量画像（纯内存快照，省略时自动退化为中性规则）。 */
    usageProfile?: AutoUsageProfileSnapshot | null;
    /**
     * 任务中途重评时正在用的来源：它还能用、又和选法挑出的不相上下时留在它上面，
     * 不为轮流、分摊或打平而换走(新任务选来源时不传)。
     */
    keepKey?: string | null;
  },
): ModelGroupPick {
  const { now } = options;
  const anyVision = !!options.needsImage && route.candidates.some((candidate, index) =>
    !candidate.off && facts[index]?.available === true && facts[index]?.acceptsImage === true);
  const rows = route.candidates.map((candidate, index) => {
    const fact = facts[index];
    const state = fact?.windows ? quotaWindowsScheduleState(fact.windows, now) : null;
    // 「余量最多的先用」按剩余占比排：说明里写的余量与排序用的是同一个窗口。
    const outerUsesHeadroom = route.strategy === 'headroom';
    const innerUsesHeadroom = candidate.via?.strategy === 'headroom';
    // 引用合并的供应商的那一行展开出来的成员(via)：同一行里按合并的供应商自己的选法挑，「余量最多」时要它自己的余量。
    const usesHeadroom = outerUsesHeadroom || innerUsesHeadroom;
    // A percentage is still displayable when the provider supplies no reset date for pace scoring.
    const headroom = usesHeadroom || !state?.quota ? modelGroupHeadroom(fact?.windows ?? null, now) : null;
    const remaining = fact?.inner ? fact.inner.headroom : headroom?.left ?? null;
    const quota = headroom?.window ?? state?.quota ?? null;
    const running = typeof fact?.running === 'number' && Number.isFinite(fact.running) && fact.running > 0
      ? Math.floor(fact.running)
      : 0;
    const payAsYouGo = fact?.payAsYouGo === true && quota === null && !fact?.inner;
    const defaultTier: ModelGroupTier = fact?.defaultTier ?? (payAsYouGo ? 'fallback' : 'primary');
    const innerTier: ModelGroupTier = candidate.tier ?? defaultTier;
    const outerTier: ModelGroupTier = candidate.via?.tier ?? innerTier;
    return {
      candidate, index, key: modelGroupCandidateKey(candidate),
      noVision: anyVision && fact?.acceptsImage !== true,
      usable: !candidate.off && fact?.available === true && !(anyVision && fact?.acceptsImage !== true),
      // 内层(电脑组、几个账号)按它下一个会接任务的那一个判断；说明里写的额度窗口仍是读到的那一份。
      limited: fact?.inner ? fact.inner.limited : state?.limited ?? false,
      limitedUntilMs: fact?.inner ? (fact.inner.limitedUntilMs ?? null) : state?.resetAtMs ?? null,
      tight: fact?.inner ? fact.inner.fiveHourTight : state?.fiveHourTight ?? false,
      urgency: fact?.inner ? fact.inner.urgency : state?.urgency ?? null,
      quota,
      headroom: outerUsesHeadroom ? remaining : null,
      // 外层「按权重」看那一行的权重；成员自己的权重只在同一行里用。
      weight: modelGroupWeight(candidate.via ? candidate.via.weight : candidate.weight),
      group: candidate.via?.key ?? null,
      innerHeadroom: innerUsesHeadroom ? remaining : null,
      payAsYouGo,
      innerTier,
      outerTier,
      tier: outerTier,
      running,
    };
  });
  // 引用合并的供应商的那几行(2026-12-01 用户裁决)分两层挑：同一行的几个成员先按那条合并的供应商自己的选法挑出一个，
  // 只有它代表这一行参加这条路由的选法，其余成员留作备用。一行里的成员都撞了上限时全留着，由下面「最早恢复」那一步去挑。
  // 「轮流」「按权重」在同一行里不另记位置与计数：轮流接着上一次采用的往下数，按权重退化成按权重最大的先用。
  const benched = new Set<number>();
  const innerWhy = new Map<string, ModelGroupTraceWhy>();
  const groupRep = new Map<string, (typeof rows)[number]>();
  const groupSize = new Map<string, number>();
  const groups = new Map<string, (typeof rows)[number][]>();
  for (const row of rows) if (row.group) groups.set(row.group, [...(groups.get(row.group) ?? []), row]);
  for (const [group, members] of groups) {
    const inUsable = members.filter((row) => row.usable);
    const inReady = inUsable.filter((row) => !row.limited);
    groupSize.set(group, inUsable.length);
    if (inReady.length === 0) continue;
    const strategy = members[0].candidate.via!.strategy;
    let winner = inReady[0];
    let reason: ModelGroupTraceWhy = strategy;
    if (strategy === 'expiring') {
      const innerReady = inReady.map((row) => ({ ...row, tier: row.innerTier }));
      const innerEnabled = members.filter((row) => !row.candidate.off).map((row) => ({ ...row, tier: row.innerTier }));
      const auto = pickAutoCandidate(innerReady, innerEnabled, { now, lastPickedKey: options.lastPickedKey, usageProfile: options.usageProfile, keepKey: options.keepKey });
      winner = inReady.find((row) => row.index === auto.picked.index) ?? inReady[0];
      reason = auto.why;
    } else {
      const result = pickRouteMember(members.map((row) => {
        const cost = costOf(facts[row.index]);
        return {
          key: row.key, usable: row.usable && !row.limited, paused: false, running: row.running,
          limit: Number.POSITIVE_INFINITY, weight: modelGroupWeight(row.candidate.weight),
          urgency: row.urgency, fiveHourTight: row.tight, headroom: row.innerHeadroom,
          cost: Number.isFinite(cost) ? cost : null,
        };
      }), strategy, { lastPicked: options.lastPickedKey ?? null });
      winner = inReady.find((row) => row.key === result.key) ?? inReady[0];
      const keep = options.keepKey ? inReady.find((row) => row.key === options.keepKey) : undefined;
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
  /** 这条路由的选法眼里的一项：普通来源是它自己，合并的那一行是整行。 */
  const entryKey = (row: (typeof rows)[number]) => modelGroupCandidateRowKey(row.candidate);
  const lastRow = options.lastPickedKey ? rows.find((row) => row.key === options.lastPickedKey) : undefined;
  const outerLast = options.lastPickedRowKey ?? (lastRow ? entryKey(lastRow) : options.lastPickedKey ?? null);
  const enabledOuter = rows.filter((row) => !row.candidate.off && !benched.has(row.index));
  const usable = rows.filter((row) => row.usable && !benched.has(row.index));
  const ready = usable.filter((row) => !row.limited);
  const current = options.keepKey ? rows.find((row) => row.key === options.keepKey) : undefined;
  const keep = current ? ready.find((row) => entryKey(row) === entryKey(current)) : undefined;

  let picked: (typeof rows)[number] | null = null;
  let why: ModelGroupTraceWhy = 'only';
  let weightStep: RouteWeightStep | undefined;
  /** 选法自己的理由；只有一个能用时仍写 only。 */
  let strategyWhy: ModelGroupTraceWhy = route.strategy;
  if (ready.length > 0) {
    if (route.strategy === 'expiring') {
      const auto = pickAutoCandidate(ready, enabledOuter, {
        now,
        lastPickedKey: ready.find((row) => entryKey(row) === outerLast)?.key,
        usageProfile: options.usageProfile,
        keepKey: keep?.key ?? options.keepKey,
      });
      picked = auto.picked;
      strategyWhy = auto.why;
      why = usable.length === 1 ? 'only' : strategyWhy;
    } else {
      // 合并的那一行在这里只占一项(挑出来的那个成员；一个都不能用时是它的第一个成员)，键是整行的：轮流的位置、按权重的计数
      // 都按行记，行里换了成员也还是同一项。
      const entries = rows.filter((row) => !benched.has(row.index)
        && (!row.group || innerWhy.has(row.group) || row === groups.get(row.group)![0]));
      const result = pickRouteMember(entries.map((row) => {
        const cost = costOf(facts[row.index]);
        return {
          key: entryKey(row), usable: row.usable && !row.limited, paused: false, running: row.running,
          limit: Number.POSITIVE_INFINITY, weight: row.weight,
          urgency: row.urgency, fiveHourTight: row.tight, headroom: row.headroom,
          cost: Number.isFinite(cost) ? cost : null,
        };
      }), route.strategy, { lastPicked: outerLast, weightCounters: options.weightCounters });
      picked = ready.find((row) => entryKey(row) === result.key) ?? ready[0];
      weightStep = result.weightStep;
      if (keep && keep !== picked && keepsCurrent(route.strategy, keep, picked, facts)) {
        picked = keep;
        weightStep = undefined;
      }
      // 谁都读不到额度／谁都没有标价时只是按列表顺序取了第一个，不说它余量最多、最省钱。
      if (result.plain) strategyWhy = 'order';
      else if (route.strategy === 'drain' && entryKey(picked) !== outerLast && entries.some((row) => entryKey(row) === outerLast)) {
        strategyWhy = 'drainNext';
      }
      why = usable.length === 1 ? 'only' : strategyWhy;
      if (why === 'cheapest') {
        const cost = costOf(facts[picked.index]);
        // 谁都没有标价时只是按列表顺序取了第一个，不说它最省钱。
        why = cost === 0 && facts[picked.index]?.windows ? 'cheapestFree' : Number.isFinite(cost) ? 'cheapest' : 'order';
      }
    }
  } else if (usable.length > 0) {
    // 全都撞了上限：选最早恢复的那个，任务照常建立，由现有的「等额度恢复后自动继续」接手。
    picked = usable.reduce((best, row) =>
      (row.limitedUntilMs ?? Number.POSITIVE_INFINITY) < (best.limitedUntilMs ?? Number.POSITIVE_INFINITY) ? row : best);
    why = usable.length === 1 ? 'only' : 'soonest';
  }

  // 这条路由里能用的只有合并的那一行时，「只有这一个」说的不是实情：写它在行里是怎么被挑出来的。
  if (picked?.group && why === 'only' && (groupSize.get(picked.group) ?? 0) > 1) why = innerWhy.get(picked.group) ?? why;

  const trace = rows.map((row): ModelGroupTraceEntry => {
    const fact = facts[row.index];
    const base = {
      agentKind: row.candidate.agentKind, providerId: row.candidate.providerId, model: row.candidate.model,
      ...(row.candidate.agentDeviceId ? { agentDeviceId: row.candidate.agentDeviceId } : {}),
      ...(row.candidate.accountId ? { accountId: row.candidate.accountId } : {}),
      modelName: fact?.modelName || row.candidate.model, sourceName: fact?.sourceName || row.candidate.providerId,
      quota: row.quota,
    };
    if (row === picked) return { ...base, state: 'picked', why, ...(row.limited ? { limitedUntilMs: row.limitedUntilMs } : {}) };
    if (row.candidate.off) return { ...base, state: 'skipped', why: 'off' };
    if (fact?.available !== true) return { ...base, state: 'skipped', why: 'unavailable' };
    if (row.noVision) return { ...base, state: 'skipped', why: 'noVision' };
    if (row.limited) return { ...base, state: 'skipped', why: 'limited', limitedUntilMs: row.limitedUntilMs };
    // 只有自动选法时，5 小时快满与优先级档位保留才是没选它的原因；别的选法下它只是没轮到。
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
        isBenchedMember ? groups.get(row.group!)!.filter((other) => other.usable && !other.limited) : ready,
        (entry) => (isBenchedMember ? entry.innerTier : entry.outerTier),
      )
      : { state: 'standby' as const, why: 'standby' as ModelGroupTraceWhy };
    // 当合并供应商整行在外层被更高优先级挡住(备用/兜底)时，行内备选成员至少与代表同一保留档位，避免预览里排到代表前面。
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
    ...(options.needsImage ? { image: anyVision ? 'applied' as const : 'fallback' as const } : {}),
    ...(weightStep ? { weightStep } : {}),
  };
}
