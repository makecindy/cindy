import type { ModelGroupAlignmentActivityWindow } from '../../shared/modelGroups.js';

export const MODEL_GROUP_ALIGNMENT_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MODEL_GROUP_RETIRING_ALIGNMENT_EXPIRY = Number.MAX_SAFE_INTEGER;

export function modelGroupAlignmentExpired(alignment: { expiresAt?: number; scheduledAt?: number }, now: number, lastActiveAt?: number): boolean {
  const expiresAt = alignment.expiresAt ?? (alignment.scheduledAt ?? lastActiveAt ?? now) + MODEL_GROUP_ALIGNMENT_WINDOW_MS;
  return expiresAt <= now;
}

export interface AlignmentSource {
  key: string;
  weight: number;
  retiring?: true;
}

export interface AlignmentTask {
  id: string;
  source: string | null;
  currentSource?: string;
  activeAt: number;
  running: boolean;
  retiring?: boolean;
  pending: boolean;
  alignedAt?: number;
  cacheExpired: boolean;
  contextTokens: number;
  targets: readonly { source: string; key: string; accountOnly: boolean }[];
  blocked: readonly { source: string; reason: 'context' | 'unavailable' | 'engine' }[];
}

type AlignmentBlock = AlignmentTask['blocked'][number]['reason'] | 'pending';

export function isRetiringAlignmentTask(task: AlignmentTask, retiring: ReadonlySet<string>): boolean {
  return task.retiring === true || (task.source !== null && retiring.has(task.source));
}

export interface AlignmentPlan {
  total: number;
  unassigned: number;
  sources: { key: string; actual: number; target: number | null; projected: number; retiring?: true }[];
  aligned: boolean | null;
  moves: { sessionId: string; from: string; to: string; targetKey: string }[];
  blocked: AlignmentBlock[];
}

export function modelGroupFitsContext(contextTokens: number, window?: number | null): boolean {
  return !(contextTokens > 0) || !window || window >= Math.ceil(contextTokens * 1.1);
}

export function modelGroupAlignmentFitsContext(
  contextTokens: number | null | undefined,
  currentWindow: number | null | undefined,
  targetWindow: number | null | undefined,
  requiresKnownTarget = false,
): boolean {
  if (requiresKnownTarget && !(typeof targetWindow === 'number' && Number.isFinite(targetWindow) && targetWindow > 0)) return false;
  if (typeof contextTokens === 'number' && Number.isFinite(contextTokens) && contextTokens > 0) {
    return modelGroupFitsContext(contextTokens, targetWindow);
  }
  return typeof currentWindow === 'number' && Number.isFinite(currentWindow) && currentWindow > 0
    && typeof targetWindow === 'number' && Number.isFinite(targetWindow) && targetWindow >= currentWindow;
}

function alignmentWeights(sources: readonly AlignmentSource[], strategy: 'weighted' | 'rotate') {
  return sources.map(source => source.retiring || source.weight <= 0 ? 0 : strategy === 'rotate' ? 1 : source.weight);
}

export function alignmentTargets(sources: readonly AlignmentSource[], total: number, strategy: 'weighted' | 'rotate'): number[] {
  const weights = alignmentWeights(sources, strategy);
  const denominator = weights.reduce((sum, weight) => sum + weight, 0);
  if (!denominator) return weights.map(() => 0);
  const targets = weights.map(weight => Math.floor(weight * total / denominator));
  const remainders = weights.map((weight, index) => ({ index, remainder: (weight * total) % denominator }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  const remaining = total - targets.reduce((sum, target) => sum + target, 0);
  for (const { index } of remainders.slice(0, remaining)) targets[index]++;
  return targets;
}

interface FlowEdge { to: number; capacity: number; cost: bigint; reverse: number }

function addFlowEdge(graph: FlowEdge[][], from: number, to: number, capacity: number, cost: bigint): FlowEdge {
  const edge = { to, capacity, cost, reverse: graph[to].length };
  graph[to].push({ to: from, capacity: 0, cost: -cost, reverse: graph[from].length });
  graph[from].push(edge);
  return edge;
}

function improveFlow(graph: FlowEdge[][], start: number, end: number): boolean {
  const distance: (bigint | undefined)[] = graph.map(() => undefined);
  const previous: ({ from: number; edge: FlowEdge } | undefined)[] = graph.map(() => undefined);
  const queued = new Set([start]);
  distance[start] = 0n;
  for (const from of queued) {
    queued.delete(from);
    if (from === end) continue;
    for (const edge of graph[from]) {
      if (edge.capacity <= 0) continue;
      const next = distance[from]! + edge.cost;
      const existing = distance[edge.to];
      if (existing !== undefined && next >= existing) continue;
      distance[edge.to] = next;
      previous[edge.to] = { from, edge };
      queued.add(edge.to);
    }
  }
  if ((distance[end] ?? 0n) >= 0n) return false;
  for (let node = end; node !== start;) {
    const step = previous[node]!;
    step.edge.capacity--;
    graph[node][step.edge.reverse].capacity++;
    node = step.from;
  }
  return true;
}

function shareBounds(sources: readonly AlignmentSource[], total: number, strategy: string) {
  if (strategy !== 'weighted' && strategy !== 'rotate') return null;
  const weights = alignmentWeights(sources, strategy);
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  return totalWeight ? weights.map(weight => {
    const share = weight * total / totalWeight;
    return { min: Math.floor(share), max: Math.ceil(share) };
  }) : null;
}

function withinShares(counts: readonly number[], bounds: readonly { min: number; max: number }[]): boolean {
  return bounds.every(({ min, max }, index) => counts[index] >= min && counts[index] <= max);
}

function recentlyAligned(task: AlignmentTask, now: number): boolean {
  return task.alignedAt !== undefined && now - task.alignedAt < MODEL_GROUP_ALIGNMENT_WINDOW_MS;
}

function compareAlignmentTasks(a: AlignmentTask, b: AlignmentTask, now: number): number {
  return Number(a.running) - Number(b.running)
    || Number(recentlyAligned(a, now)) - Number(recentlyAligned(b, now))
    || Number(b.cacheExpired) - Number(a.cacheExpired)
    || a.contextTokens - b.contextTokens;
}

function planRatioMoves(
  sources: readonly AlignmentSource[],
  tasks: readonly AlignmentTask[],
  sourceIndex: ReadonlyMap<string, number>,
  actual: readonly number[],
  bounds: readonly { min: number; max: number }[],
  now: number,
) {
  const projected = [...actual];
  const moves: AlignmentPlan['moves'] = [];
  const blocked = new Set<AlignmentBlock>();
  const candidates = tasks.filter(task => task.source !== null && sourceIndex.has(task.source));
  const edgeOptions = candidates.flatMap(task => {
    const from = sourceIndex.get(task.source!)!;
    if (task.pending) {
      blocked.add('pending');
      return [];
    }
    for (const { source, reason } of task.blocked) {
      const to = sourceIndex.get(source);
      if (to !== undefined && actual[to] < bounds[to].max) blocked.add(reason);
    }
    return task.targets.flatMap(target => {
      const to = sourceIndex.get(target.source);
      return to !== undefined && to !== from && bounds[to].max > 0 ? [{ task, from, to, target }] : [];
    });
  }).sort((a, b) => compareAlignmentTasks(a.task, b.task, now) || Number(b.target.accountOnly) - Number(a.target.accountOnly)
    || a.task.id.localeCompare(b.task.id) || a.to - b.to);

  const taskNode = new Map(candidates.map((task, index) => [task.id, sources.length + index]));
  const start = sources.length + candidates.length;
  const end = start + 1;
  const graph: FlowEdge[][] = Array.from({ length: end + 1 }, () => []);
  const taskCount = BigInt(tasks.length);
  const recentMovePenalty = taskCount * BigInt(edgeOptions.length) + 1n;
  const runningMovePenalty = (taskCount + 1n) * recentMovePenalty;
  const moveCost = (taskCount + 1n) * runningMovePenalty;
  const gapBenefit = (taskCount + 1n) * (moveCost + runningMovePenalty + recentMovePenalty);
  for (const [index, { min, max }] of bounds.entries()) {
    const count = actual[index];
    const excess = Math.max(0, count - max);
    const shortage = Math.max(0, min - count);
    const spare = Math.max(0, count - min) - excess;
    const room = Math.max(0, max - count) - shortage;
    if (excess) addFlowEdge(graph, start, index, excess, -gapBenefit);
    if (spare) addFlowEdge(graph, start, index, spare, 0n);
    if (shortage) addFlowEdge(graph, index, end, shortage, -gapBenefit);
    if (room) addFlowEdge(graph, index, end, room, 0n);
  }
  for (const task of candidates) {
    addFlowEdge(graph, sourceIndex.get(task.source!)!, taskNode.get(task.id)!, 1, 0n);
  }
  const choices = edgeOptions.map((option, rank) => ({
    ...option,
    edge: addFlowEdge(graph, taskNode.get(option.task.id)!, option.to, 1, moveCost + (option.task.running ? runningMovePenalty : 0n)
      + (recentlyAligned(option.task, now) ? recentMovePenalty : 0n) + BigInt(rank)),
  }));
  while (improveFlow(graph, start, end)) {}
  for (const { task, from, to, target, edge } of choices) {
    if (edge.capacity !== 0) continue;
    projected[from]--;
    projected[to]++;
    moves.push({ sessionId: task.id, from: sources[from].key, to: sources[to].key, targetKey: target.key });
  }
  return { moves, projected, blocked };
}

function planRetiringMoves(
  sources: readonly AlignmentSource[],
  tasks: readonly AlignmentTask[],
  strategy: string,
  sourceIndex: ReadonlyMap<string, number>,
  now: number,
) {
  const moves: AlignmentPlan['moves'] = [];
  const blocked = new Set<AlignmentBlock>();
  const weights = alignmentWeights(sources, strategy === 'rotate' ? 'rotate' : 'weighted');
  const assigned = sources.map(() => 0);
  const plannedTasks: AlignmentTask[] = [];
  let pendingCount = 0;
  for (const task of tasks) {
    const from = task.source === null ? undefined : sourceIndex.get(task.source);
    if (task.pending && from !== undefined && weights[from] > 0) {
      assigned[from]++;
      pendingCount++;
    }
  }
  for (const task of [...tasks].sort((a, b) => compareAlignmentTasks(a, b, now) || a.id.localeCompare(b.id))) {
    const from = task.source === null ? undefined : sourceIndex.get(task.source);
    if (from !== undefined && !sources[from].retiring) continue;
    if (task.pending) {
      blocked.add('pending');
      continue;
    }
    if (from === undefined || (strategy !== 'weighted' && strategy !== 'rotate')) {
      blocked.add('unavailable');
      continue;
    }
    let best: { index: number; target: AlignmentTask['targets'][number] } | undefined;
    for (const target of task.targets) {
      const index = sourceIndex.get(target.source);
      if (index === undefined || !weights[index]) continue;
      const difference = best ? (assigned[index] + 1) * weights[best.index] - (assigned[best.index] + 1) * weights[index] : 0;
      if (!best || difference < 0 || (difference === 0 && index < best.index)
        || (index === best.index && target.accountOnly && !best.target.accountOnly)) best = { index, target };
    }
    if (best) {
      assigned[best.index]++;
      plannedTasks.push({ ...task, source: best.target.source });
      moves.push({ sessionId: task.id, from: sources[from].key, to: best.target.source, targetKey: best.target.key });
    } else {
      const reasons = task.blocked.filter(({ source }) => weights[sourceIndex.get(source) ?? -1] > 0);
      for (const { reason } of reasons) blocked.add(reason);
      if (!reasons.length) blocked.add('unavailable');
    }
  }
  const bounds = shareBounds(sources, pendingCount + moves.length, strategy);
  if (!moves.length || !bounds || withinShares(assigned, bounds)) return { moves, blocked };

  const balanced = planRatioMoves(sources, plannedTasks, sourceIndex, assigned, bounds, now);
  const destinations = new Map(balanced.moves.map(move => [move.sessionId, move]));
  return {
    moves: moves.map(move => {
      const destination = destinations.get(move.sessionId);
      return destination ? { ...move, to: destination.to, targetKey: destination.targetKey } : move;
    }),
    blocked,
  };
}

export function planModelGroupAlignment(
  sources: readonly AlignmentSource[],
  tasks: readonly AlignmentTask[],
  strategy: string,
  now: number,
  activityWindow: ModelGroupAlignmentActivityWindow = '1',
): AlignmentPlan {
  const retiring = new Set(sources.filter(source => source.retiring).map(source => source.key));
  const since = now - Number(activityWindow) * MODEL_GROUP_ALIGNMENT_WINDOW_MS;
  const activePool: AlignmentTask[] = [];
  const retiringTasks: AlignmentTask[] = [];
  for (const task of tasks) {
    if (isRetiringAlignmentTask(task, retiring)) retiringTasks.push(task);
    else if (task.activeAt > since) activePool.push(task);
  }
  const sourceIndex = new Map(sources.map((source, index) => [source.key, index]));
  const actual = sources.map(() => 0);
  let unassigned = 0;
  for (const task of activePool) {
    const index = task.source === null ? undefined : sourceIndex.get(task.source);
    if (index === undefined) unassigned++;
    else actual[index]++;
  }
  const assigned = activePool.length - unassigned;
  const bounds = shareBounds(sources, assigned, strategy);
  const aligned = bounds ? withinShares(actual, bounds) : null;
  const { moves, projected, blocked } = bounds && !aligned
    ? planRatioMoves(sources, activePool, sourceIndex, actual, bounds, now)
    : { moves: [], projected: [...actual], blocked: new Set<AlignmentBlock>() };

  const infeasible = !!bounds && !withinShares(projected, bounds);
  const targets = bounds ? (infeasible && (strategy === 'weighted' || strategy === 'rotate')
    ? alignmentTargets(sources, assigned, strategy) : projected) : null;
  if (infeasible && !blocked.size) blocked.add('unavailable');
  const migration = planRetiringMoves(sources, retiringTasks, strategy, sourceIndex, now);
  const moving = new Set(migration.moves.map(move => move.sessionId));
  for (const task of retiringTasks) {
    const origin = task.currentSource && retiring.has(task.currentSource) ? task.currentSource : task.source;
    const index = origin === null ? undefined : sourceIndex.get(origin);
    if (index === undefined || !sources[index].retiring) continue;
    actual[index]++;
    if (!moving.has(task.id) && !(task.pending && task.source !== null && sourceIndex.has(task.source) && !retiring.has(task.source))) {
      projected[index]++;
    }
  }
  return {
    total: activePool.length + retiringTasks.length,
    unassigned,
    sources: sources.map((source, index) => source.retiring
      ? { key: source.key, actual: actual[index], target: 0, projected: projected[index], retiring: true }
      : { key: source.key, actual: actual[index], target: targets?.[index] ?? null, projected: projected[index] }),
    aligned: migration.moves.length || migration.blocked.size ? false : aligned,
    moves: [...moves, ...migration.moves],
    blocked: [...new Set([...(infeasible ? blocked : []), ...migration.blocked])],
  };
}
