import type { RouteStrategy } from '../../shared/routeStrategy.js';

export interface SchedulableMember {
  key: string;
  usable: boolean;
  paused: boolean;
  running: number;
  selectionRunning?: number;
  residentLoad?: number;
  roundSlots?: number;
  limit: number;
  weight: number;
  urgency?: number | null;
  fiveHourTight?: boolean;
  fiveHourLeft?: number | null;
  minWindowLeft?: number | null;
  quotaSpent?: boolean;
  headroom?: number | null;
  cost?: number | null;
}

export interface PickOptions {
  exclude?: ReadonlySet<string>;
  lastPicked?: string | null;
  roundPicks?: number;
  weightCounters?: ReadonlyMap<string, number>;
  keepUnknownQuota?: boolean;
  rotateTies?: boolean;
}

export interface RouteWeightStep {
  participants: { key: string; weight: number }[];
  pickedKey: string;
}

export interface RoutePick {
  key: string | null;
  weightStep?: RouteWeightStep;
  plain?: true;
}

export const PROVIDER_GROUP_SIMILAR_URGENCY = 0.9;

export const PROVIDER_GROUP_ACTIVE_LOAD_DECAY = 0.5;

export const PROVIDER_GROUP_LIMIT_SATURATION_DECAY = 1;

export const ROUTE_FIVE_HOUR_SHARE_PERCENT = 15;

export function effectiveRouteUrgency(
  member: Pick<SchedulableMember, 'urgency' | 'running' | 'selectionRunning' | 'limit'>,
): number | null {
  if (typeof member.urgency !== 'number' || !Number.isFinite(member.urgency)) return null;
  if (member.urgency <= 0) return member.urgency;
  const active = Math.max(0, activeLoadOf(member));
  if (!Number.isFinite(active)) return 0;
  const saturation = Number.isFinite(member.limit) && member.limit > 0
    ? Math.min(1, Math.max(0, member.running) / member.limit)
    : 0;
  return member.urgency / (1 + PROVIDER_GROUP_ACTIVE_LOAD_DECAY * active + PROVIDER_GROUP_LIMIT_SATURATION_DECAY * saturation);
}

export function fiveHourTightFor(member: Pick<SchedulableMember, 'fiveHourLeft' | 'fiveHourTight' | 'running'>): boolean {
  if (typeof member.fiveHourLeft === 'number' && Number.isFinite(member.fiveHourLeft)) {
    return member.fiveHourLeft / (Math.max(0, member.running) + 1) <= ROUTE_FIVE_HOUR_SHARE_PERCENT;
  }
  return member.fiveHourTight === true;
}

export function applyRouteWeightStep(
  counters: ReadonlyMap<string, number> | undefined,
  step: RouteWeightStep,
): Map<string, number> {
  const next = new Map(counters);
  let total = 0;
  for (const { key, weight } of step.participants) {
    next.set(key, (next.get(key) ?? 0) + weight);
    total += weight;
  }
  next.set(step.pickedKey, (next.get(step.pickedKey) ?? 0) - total);
  return next;
}

export function pickRouteMember(
  members: readonly SchedulableMember[],
  strategy: RouteStrategy,
  options: PickOptions = {},
): RoutePick {
  const open = routeSchedulingCandidates(members, strategy, options);
  if (open.length === 0) return { key: null };
  const lastIndex = options.lastPicked ? members.findIndex((m) => m.key === options.lastPicked) : -1;
  const after = () => open.find((m) => members.indexOf(m) > lastIndex) ?? open[0];
  switch (strategy) {
    case 'order':
      return { key: open[0].key };
    case 'rotate': {
      const last = open.find((m) => m.key === options.lastPicked);
      if (last && (options.roundPicks ?? 1) < (last.roundSlots ?? 1)) return { key: last.key };
      return { key: after().key };
    }
    case 'drain': {
      const last = open.find((m) => m.key === options.lastPicked);
      return { key: (last ?? after()).key };
    }
    case 'weighted': {
      const rows = open.map((m) => ({ key: m.key, weight: Math.max(1, m.weight) }));
      const score = (row: (typeof rows)[number]) => (options.weightCounters?.get(row.key) ?? 0) + row.weight;
      const best = rows.reduce((top, row) => (score(row) > score(top) ? row : top));
      return { key: best.key, weightStep: { participants: rows, pickedKey: best.key } };
    }
    case 'headroom': {
      const known = open.filter((m) => typeof m.headroom === 'number' && Number.isFinite(m.headroom));
      if (known.length === 0) return { key: open[0].key, plain: true };
      return { key: known.reduce((best, m) => (m.headroom! > best.headroom! ? m : best)).key };
    }
    case 'cheapest': {
      const best = open.reduce((top, m) => (costOf(m) < costOf(top) ? m : top));
      return Number.isFinite(costOf(best)) ? { key: best.key } : { key: best.key, plain: true };
    }
    case 'expiring':
    default:
      return { key: leastBusy(open, members, lastIndex, options.rotateTies === true).key };
  }
}

export function routeSchedulingCandidates(
  members: readonly SchedulableMember[],
  strategy: RouteStrategy,
  options: PickOptions = {},
): readonly SchedulableMember[] {
  const reachable = openMembers(members, options);
  const withPlan = reachable.filter((m) => !m.quotaSpent);
  const open = withPlan.length > 0 ? withPlan : reachable;
  return strategy === 'expiring' ? byQuota(open, options.keepUnknownQuota === true) : open;
}

function byQuota(open: readonly SchedulableMember[], keepUnknown: boolean): readonly SchedulableMember[] {
  const roomy = open.filter((member) => !fiveHourTightFor(member));
  const pool = roomy.length > 0 ? roomy : open;
  const scored = pool.map((member) => ({ member, urgency: effectiveRouteUrgency(member) }));
  const urgencies = scored.filter((entry) => entry.urgency !== null).map((entry) => entry.urgency!);
  if (urgencies.length === 0) return pool;
  const top = Math.max(...urgencies);
  return scored
    .filter((entry) => entry.urgency !== null ? entry.urgency >= top * PROVIDER_GROUP_SIMILAR_URGENCY : keepUnknown)
    .map((entry) => entry.member);
}

function eligibleMembers(members: readonly SchedulableMember[], options: Pick<PickOptions, 'exclude'>) {
  return members.filter((m) => m.usable && !m.paused && !options.exclude?.has(m.key));
}

function openMembers(members: readonly SchedulableMember[], options: Pick<PickOptions, 'exclude'>) {
  return eligibleMembers(members, options).filter((m) => m.running < m.limit);
}

export function routeMembersFull(
  members: readonly SchedulableMember[],
  options: Pick<PickOptions, 'exclude'> = {},
): boolean {
  const eligible = eligibleMembers(members, options);
  return eligible.length > 0 && eligible.every((m) => m.running >= m.limit);
}

function activeLoadOf(member: Pick<SchedulableMember, 'running' | 'selectionRunning'>): number {
  const value = member.selectionRunning ?? member.running;
  return Number.isFinite(value) ? value : Number.POSITIVE_INFINITY;
}

function residentOf(member: SchedulableMember): number {
  return typeof member.residentLoad === 'number' && Number.isFinite(member.residentLoad) && member.residentLoad > 0
    ? member.residentLoad
    : 0;
}

function leastBusy(
  open: readonly SchedulableMember[],
  allMembers: readonly SchedulableMember[],
  lastIndex: number,
  rotateTies: boolean,
): SchedulableMember {
  let minRunning = Number.POSITIVE_INFINITY;
  for (const m of open) {
    const load = activeLoadOf(m);
    if (load < minRunning) minRunning = load;
  }
  const leastRunning = open.filter((m) => activeLoadOf(m) === minRunning);

  let minResident = Number.POSITIVE_INFINITY;
  for (const m of leastRunning) {
    const res = residentOf(m);
    if (res < minResident) minResident = res;
  }
  const tied = leastRunning.filter((m) => residentOf(m) === minResident);

  if (rotateTies && lastIndex >= 0 && tied.length > 1) {
    return tied.find((m) => allMembers.indexOf(m) > lastIndex) ?? tied[0];
  }
  return tied[0];
}

function costOf(member: SchedulableMember): number {
  return typeof member.cost === 'number' && Number.isFinite(member.cost) && member.cost >= 0
    ? member.cost
    : Number.POSITIVE_INFINITY;
}
