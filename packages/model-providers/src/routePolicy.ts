/**
 * 派单策略：给固定前台选一条执行路线，并判断“值不值得派”。
 *
 * 纯函数，不做 IO、不发请求、不预留费用。所有“谁更强”的分数来自随包目录
 * `reference/arena-frontier.json`（Arena 智能体榜，冷启动用），成本以本机实测为准。
 *
 * 判断顺序（与插件版 `cindy-task-router` 一致，便于两边对照）：
 *   1. 过滤：目录里没有、不可用、缺能力、刚失败过、没有同口径分数、超预算/超时 → 排除并给理由；
 *   2. 质量下限 = 最高可行分 − qualityGap；在其上取最便宜的一条（Pareto 前沿上“同等质量里最便宜”）；
 *   3. 用户显式指定路线优先于阈值；
 *   4. 选中的是前台 → self；前台达不到质量下限或不可行 → delegate；
 *   5. 前台仍满足质量下限时，只有派单“交付开销”比自办低至少 dispatchMargin 才派，否则 self。
 */
import arenaFrontierJson from '../reference/arena-frontier.json' with { type: 'json' };
import { effortRank } from './effortResolution.js';
import type { AgentKind, Effort } from './types.js';

export const ROUTE_FIELDS = ['engine', 'provider', 'model', 'effort'] as const;
export type RouteEngine = AgentKind | 'acp';
export type RouteTuple = readonly [RouteEngine, string, string, string];

export type ArenaBoard = 'code' | 'work' | 'chat';
export type RouteTaskType = ArenaBoard | 'document' | 'qa' | string;

/** 任务类型 → Arena 榜。文档类归 Work，问答归 Chat，其余回落到 Overall（本表暂无）。 */
const BOARD_FOR_TASK: Record<string, ArenaBoard> = {
  code: 'code',
  document: 'work',
  work: 'work',
  qa: 'chat',
  chat: 'chat',
};

export interface RouteCandidate {
  engine: RouteEngine;
  provider: string;
  model: string;
  effort: string;
  available: boolean;
  capabilities: readonly string[];
  /** 同口径任务分数；缺省时按 Arena 榜补。 */
  taskScores?: Readonly<Record<string, number>>;
  /** 本机实测的每任务成本上限（美分）。未知就是未知，不要填 0。 */
  costCeilingCents?: number;
  /**
   * 这个成本数字的来源：本机实测（同任务历史）、Arena 每任务中位成本、或调用方直接给定。
   * 界面要如实显示口径——参考值不能冒充实测。
   */
  costSource?: 'measured' | 'arena-median' | 'caller';
  durationCeilingSeconds?: number;
  allowanceEstimates?: Readonly<Record<string, number>>;
  /** 本机实测：这一路线的每轮成本与期望轮次，用于算“交付开销”。 */
  costPerTurnCents?: number;
  expectedTurns?: number;
  /** 交接一轮的成本；省略时用前台的每轮成本。 */
  handoffCents?: number;
  /** 验收一轮的成本；机器验收时为 0。 */
  verifyCents?: number;
  /** 同类任务的实测失败率，用来算返工。 */
  failureRate?: number;
}

export interface RouteRequest {
  frontDesk: RouteTuple;
  taskType: RouteTaskType;
  originalRequest: string;
  acceptance: string;
  requiredCapabilities: readonly string[];
  budgetCents: number;
  spentCents?: number;
  /** 允许比最高分低多少分。0..100。 */
  qualityGap?: number;
  remainingSeconds?: number;
  /** 验收可由机器判定时，派单不需要再花一轮让前台复核。 */
  acceptanceMachineCheckable?: boolean;
  /** 派单必须比自办便宜多少比例才值得（默认 0.15）。 */
  dispatchMargin?: number;
  preferredRoute?: RouteTuple;
  failure?: { route: RouteTuple; evidence: string };
  allowance?: { bucket: string; limitUnits: number; spentUnits?: number };
}

export type RouteExclusionReason =
  | 'route_not_in_cindy_catalog'
  | 'effort_not_in_cindy_catalog'
  | 'route_unavailable'
  | 'missing_capability'
  | 'previous_route_failed'
  | 'no_comparable_task_score'
  | 'outside_budget_or_unknown_cost'
  | 'outside_allowance_budget_or_unknown_usage'
  | 'outside_deadline_or_unknown_duration';

export type RouteAction = 'self' | 'delegate' | 'escalate' | 'blocked';

export type RouteSelectionReason =
  | 'user_selected_route'
  | 'previous_route_failed'
  | 'front_desk_on_frontier'
  | 'front_desk_infeasible'
  | 'quality_required'
  | 'cost_margin_met'
  | 'dispatch_margin_not_met';

export interface RouteDecision {
  action: RouteAction;
  reason?: string;
  selectionReason?: RouteSelectionReason;
  route?: { engine: string; provider: string; model: string; effort: string };
  /** 看过但因阈值没选的那条候选。 */
  consideredRoute?: { engine: string; provider: string; model: string; effort: string };
  /** 上面那条候选自己的分数——`score` 永远属于真正执行的那条路线。 */
  consideredScore?: number | null;
  score?: number | null;
  scoreSource?: string | null;
  bestFeasibleScore?: number | null;
  requiredScore?: number | null;
  costCeilingCents?: number;
  /** 执行这条路线要花掉的完整交付成本（交接 + 执行 + 验收 + 返工），预留按它算。 */
  deliveredCents?: number;
  /** 成本口径：实测 / Arena 每任务中位 / 调用方给定。 */
  costBasis?: 'measured' | 'arena-median' | 'caller';
  remainingCentsIfFullySpent?: number;
  economics?: {
    frontDeskDeliveredCents: number | null;
    chosenDeliveredCents: number;
    dispatchMargin: number;
    machineCheckableAcceptance: boolean;
  };
  excluded: Array<{ route: RouteTuple; reason: RouteExclusionReason }>;
  handoff?: {
    originalRequest: string;
    acceptance: string;
    requiredCapabilities: string[];
    remainingBudgetCents: number;
    reservedCents: number;
    failure: RouteRequest['failure'] | null;
  };
}

export class RoutePolicyError extends Error {}

const tupleOf = (route: { engine: string; provider: string; model: string; effort: string }): RouteTuple =>
  [route.engine as RouteEngine, route.provider, route.model, route.effort];

const keyOf = (parts: readonly string[]) => JSON.stringify(parts);

const isAmount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const isTuple = (value: unknown): value is RouteTuple =>
  Array.isArray(value) && value.length === 4 && value.every(isText);

interface ArenaTable {
  asOf: string;
  boards: Record<string, { url: string; rows: Array<[string, string | null, number, number | null]> }>;
  matches: Record<string, string>;
}

const arena = arenaFrontierJson as unknown as ArenaTable;

/** 某个模型在指定任务类型下的 Arena 分数；取该模型在该榜的最高档，并写明来源。 */
export function arenaScoreFor(
  modelId: string,
  taskType: RouteTaskType,
  effort?: string,
): { index: number; usdPerTask: number | null; source: string } | null {
  const board = BOARD_FOR_TASK[taskType];
  if (!board) return null;
  const wanted = arena.matches[modelId];
  if (!wanted) return null;
  const wantedEffort = normalizeEffortName(effort);
  const columnRank = wantedEffort === null ? null : effortRank(effortForRank(wantedEffort));
  let best: { index: number; usdPerTask: number | null; effort: string | null } | null = null;
  let exact: { index: number; usdPerTask: number | null; effort: string | null } | null = null;
  /** 可比行里档位最接近、且不比本机档位更强的那一行（保守借用）。 */
  let comparable: { index: number; usdPerTask: number | null; effort: string | null; rank: number } | null = null;
  for (const [model, rowEffort, index, usdPerTask] of arena.boards[board]?.rows ?? []) {
    if (model !== wanted) continue;
    if (!best || index > best.index) best = { index, usdPerTask, effort: rowEffort };
    const rowRank = rowEffort === null ? null : effortRank(rowEffort.toLowerCase() as Effort);
    // 榜上那行没写档位：评的是模型本身，对任何本机档位都不构成更强的成绩。
    if (rowRank === null && comparable === null) {
      comparable = { index, usdPerTask, effort: rowEffort, rank: -1 };
    }
    if (wantedEffort !== null && normalizeEffortName(rowEffort) === wantedEffort
      && (!exact || index > exact.index)) {
      exact = { index, usdPerTask, effort: rowEffort };
    }
    // 先挑「可比行」：档位不比本机更强（同档或更弱）里最接近的那一行，
    // 这样本机 high 有 High+Low 两行时用 High，而不是用 Max 去判达标。
    if (columnRank !== null && rowRank !== null && rowRank <= columnRank
      && (!comparable || comparable.rank === -1 || rowRank > comparable.rank
        || (rowRank === comparable.rank && index > comparable.index))) {
      comparable = { index, usdPerTask, effort: rowEffort, rank: rowRank };
    }
  }
  if (wantedEffort === null) {
    // 没问档位：按这个模型在该榜的最好成绩回答（历史行为，来源里自带档位）。
  } else {
    if (!exact && comparable === null) return null;
    best = exact ?? comparable;
  }
  if (!best) return null;
  return {
    index: best.index,
    usdPerTask: best.usdPerTask,
    source: `arena:${board}:${arena.asOf}${best.effort ? `:${best.effort}` : ''}`,
  };
}

/** 归一后的档位名还原成目录里的写法；未知档返回原名（`effortRank` 会按最保守处理）。 */
function effortForRank(normalized: string): Effort {
  return (normalized === 'xhigh' ? 'xhigh' : normalized) as Effort;
}

/** 任务类型 → Arena 榜；没有对应榜时返回 null。 */
export function boardForTaskType(taskType: RouteTaskType): ArenaBoard | null {
  return BOARD_FOR_TASK[taskType] ?? null;
}

/** 档位名归一：Arena `xHigh` / 目录 `xhigh`、Arena `Max` / 目录 `max` 视为同一档。 */
export function normalizeEffortName(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.toLowerCase().replace(/[^a-z0-9]/g, '');
  return normalized.length ? normalized : null;
}

/** 目录里实际可用的 engine/provider/model 组合；用来挡掉“目录里没有”的候选。 */
export interface CatalogEfforts {
  /** key 为 engine/provider/model，值为该组合在目录里声明的推理档。 */
  get(key: string): readonly string[] | undefined;
}

export function catalogEffortsFrom(
  entries: ReadonlyArray<{ engine: RouteEngine; provider: string; model: string; efforts: readonly string[] }>,
): CatalogEfforts {
  const map = new Map<string, string[]>();
  for (const entry of entries) {
    const key = keyOf([entry.engine, entry.provider, entry.model]);
    map.set(key, [...new Set([...(map.get(key) ?? []), ...entry.efforts])]);
  }
  return { get: (key) => map.get(key) };
}

export function selectRoute(
  request: RouteRequest,
  candidates: readonly RouteCandidate[],
  catalog: CatalogEfforts,
): RouteDecision {
  if (!isAmount(request.budgetCents) || !isAmount(request.spentCents ?? 0)) {
    throw new RoutePolicyError('预算必须是整数美分');
  }
  const gap = request.qualityGap ?? 0;
  if (!isAmount(gap) || gap > 100) throw new RoutePolicyError('qualityGap 必须在 0..100');
  if (!isTuple(request.frontDesk)) throw new RoutePolicyError('前台路线必须是 engine/provider/model/effort 四元组');
  if (!isText(request.taskType) || !isText(request.originalRequest) || !isText(request.acceptance)) {
    throw new RoutePolicyError('工单缺少任务类型、原始需求或验收标准');
  }
  if (request.failure && (!isText(request.failure.evidence) || !isTuple(request.failure.route))) {
    return { action: 'blocked', reason: 'missing_failure_evidence', excluded: [] };
  }

  const remaining = request.budgetCents - (request.spentCents ?? 0);
  const machineCheckable = request.acceptanceMachineCheckable === true;
  const frontKey = keyOf(request.frontDesk);
  // 交接/验收成本以「前台自己干一轮」为基准；前台不在候选里时退回候选自身成本。
  const frontCostHint = candidates
    .find((candidate) => keyOf(tupleOf(candidate)) === frontKey)?.costCeilingCents;
  const preferredKey = request.preferredRoute ? keyOf(request.preferredRoute) : null;
  const required = new Set(request.requiredCapabilities);
  const excluded: RouteDecision['excluded'] = [];
  const eligible: Array<{
    candidate: RouteCandidate;
    key: string;
    score: number;
    scoreSource: string | null;
    cost: number;
    delivered: number;
    allowance: number | undefined;
  }> = [];

  for (const candidate of candidates) {
    const parts = tupleOf(candidate);
    const key = keyOf(parts);
    const declared = candidate.taskScores?.[request.taskType];
    const arenaScore = declared === undefined
      ? arenaScoreFor(candidate.model, request.taskType, candidate.effort)
      : null;
    const score = declared ?? arenaScore?.index;
    const cost = candidate.costCeilingCents;
    const delivered = !isAmount(cost)
      ? Number.POSITIVE_INFINITY
      : key === frontKey
        ? cost
        : deliveredForDispatch(candidate, frontCostHint ?? cost, machineCheckable);
    const allowanceEstimate = request.allowance
      ? candidate.allowanceEstimates?.[request.allowance.bucket]
      : undefined;
    const efforts = catalog.get(keyOf(parts.slice(0, 3)));
    let reason: RouteExclusionReason | undefined;
    if (!efforts) reason = 'route_not_in_cindy_catalog';
    else if (efforts.length > 0 && !efforts.includes(candidate.effort)) reason = 'effort_not_in_cindy_catalog';
    else if (candidate.available !== true) reason = 'route_unavailable';
    else if (![...required].every((capability) => candidate.capabilities.includes(capability))) reason = 'missing_capability';
    else if (request.failure && key === keyOf(request.failure.route)) reason = 'previous_route_failed';
    else if (score === undefined || !Number.isFinite(score)) reason = 'no_comparable_task_score';
    // 预算按完整交付开销判：交接和验收也是真金白银，不能只比模型自身的上限。
    else if (!isAmount(cost) || delivered > remaining) reason = 'outside_budget_or_unknown_cost';
    else if (request.allowance && (!isAmount(allowanceEstimate)
      || allowanceEstimate > request.allowance.limitUnits - (request.allowance.spentUnits ?? 0))) {
      reason = 'outside_allowance_budget_or_unknown_usage';
    } else if (request.remainingSeconds !== undefined
      && (!isAmount(candidate.durationCeilingSeconds) || candidate.durationCeilingSeconds > request.remainingSeconds)) {
      reason = 'outside_deadline_or_unknown_duration';
    }
    if (reason) {
      excluded.push({ route: parts, reason });
      continue;
    }
    eligible.push({
      candidate,
      key,
      score: score as number,
      scoreSource: declared !== undefined ? 'caller' : arenaScore?.source ?? null,
      cost: cost as number,
      delivered,
      allowance: allowanceEstimate,
    });
  }

  const preferred = preferredKey ? eligible.find((item) => item.key === preferredKey) : undefined;
  if (preferredKey && !preferred) {
    // 同一路线（引擎/来源/模型）在候选里存在、只是档位或可用性不合格，算“不可用”；
    // 连这个模型都没有，才算“没这条路线”。两者给用户的信息不同。
    const sameRoute = request.preferredRoute
      ? keyOf(request.preferredRoute.slice(0, 3))
      : null;
    return {
      action: 'blocked',
      reason: sameRoute && candidates.some((candidate) => keyOf(tupleOf(candidate).slice(0, 3)) === sameRoute)
        ? 'preferred_route_ineligible'
        : 'preferred_route_missing',
      excluded,
    };
  }
  if (eligible.length === 0) return { action: 'blocked', reason: 'no_feasible_route', excluded };

  const best = Math.max(...eligible.map((item) => item.score));
  const requiredScore = best - gap;
  const pickPool = eligible.filter((item) => item.score >= requiredScore);
  const pool = pickPool.length ? pickPool : eligible;
  pool.sort((a, b) => a.delivered - b.delivered
    || a.cost - b.cost
    || b.score - a.score
    || Number(b.key === frontKey) - Number(a.key === frontKey)
    || a.key.localeCompare(b.key, 'en'));
  const chosen = preferred ?? pool[0];

  const margin = request.dispatchMargin ?? 0.15;
  const frontItem = eligible.find((item) => item.key === frontKey);
  const chosenDelivered = chosen.delivered;
  const frontDeliveredForDecision = frontItem ? frontItem.delivered : null;

  let action: RouteAction;
  let selectionReason: RouteSelectionReason;
  if (preferred) {
    action = chosen.key === frontKey ? 'self' : (request.failure ? 'escalate' : 'delegate');
    selectionReason = 'user_selected_route';
  } else if (request.failure) {
    [action, selectionReason] = ['escalate', 'previous_route_failed'];
  } else if (chosen.key === frontKey) {
    [action, selectionReason] = ['self', 'front_desk_on_frontier'];
  } else if (!frontItem) {
    [action, selectionReason] = ['delegate', 'front_desk_infeasible'];
  } else if (frontItem.score < requiredScore) {
    [action, selectionReason] = ['delegate', 'quality_required'];
  } else {
    const saving = frontItem.delivered > 0
      ? (frontItem.delivered - chosenDelivered) / frontItem.delivered
      : 0;
    [action, selectionReason] = saving >= margin
      ? ['delegate', 'cost_margin_met']
      : ['self', 'dispatch_margin_not_met'];
  }

  const fallsBackToFront = action === 'self' && chosen.key !== frontKey;
  const executedItem = action === 'self' ? frontItem : chosen;
  const executed = action === 'self' ? request.frontDesk : tupleOf(chosen.candidate);
  const executedScore = executedItem?.score ?? null;
  const executedDelivered = executedItem?.delivered ?? chosen.delivered;
  const decision: RouteDecision = {
    action,
    selectionReason,
    route: { engine: executed[0], provider: executed[1], model: executed[2], effort: executed[3] },
    score: executedScore !== null && Number.isFinite(executedScore) ? executedScore : null,
    scoreSource: executedItem?.scoreSource ?? null,
    bestFeasibleScore: best,
    requiredScore,
    costCeilingCents: executedItem?.cost,
    deliveredCents: Number.isFinite(executedDelivered) ? executedDelivered : undefined,
    costBasis: executedItem?.candidate.costSource,
    remainingCentsIfFullySpent: remaining - executedDelivered,
    economics: {
      frontDeskDeliveredCents: frontDeliveredForDecision,
      chosenDeliveredCents: chosenDelivered,
      dispatchMargin: margin,
      machineCheckableAcceptance: machineCheckable,
    },
    excluded,
  };
  if (fallsBackToFront) {
    decision.consideredRoute = {
      engine: chosen.candidate.engine,
      provider: chosen.candidate.provider,
      model: chosen.candidate.model,
      effort: chosen.candidate.effort,
    };
    decision.consideredScore = Number.isFinite(chosen.score) ? chosen.score : null;
  }
  if (action !== 'self') {
    decision.handoff = {
      originalRequest: request.originalRequest,
      acceptance: request.acceptance,
      requiredCapabilities: [...required].sort(),
      remainingBudgetCents: remaining,
      reservedCents: Number.isFinite(executedDelivered) ? executedDelivered : chosen.delivered,
      failure: request.failure ?? null,
    };
  }
  return decision;
}

/**
 * 派单的交付开销：交接一轮 + 执行轮次 + 验收（机器验收为 0）+ 失败率 × 返工。
 *
 * 没给 `handoffCents` 时，交接按「前台自己干一整轮的成本上限」算。这是一个**有意的上界**：
 * 交接只写一份工单、比整轮便宜，用整轮顶替只会高估派单开销，不会把贵的方案说便宜。
 * 拿到实测值后用 `handoffCents` 覆盖。
 */
export function deliveredForDispatch(
  candidate: RouteCandidate,
  frontTurnCents: number,
  machineCheckable: boolean,
): number {
  const perTurn = candidate.costPerTurnCents ?? candidate.costCeilingCents;
  if (perTurn === undefined) return Number.POSITIVE_INFINITY;
  const turns = candidate.expectedTurns ?? 1;
  const own = turns * perTurn;
  const handoff = candidate.handoffCents ?? frontTurnCents;
  const verify = machineCheckable ? 0 : (candidate.verifyCents ?? frontTurnCents);
  const rework = (candidate.failureRate ?? 0) * own;
  return handoff + own + verify + rework;
}

export const arenaFrontier = arena;
