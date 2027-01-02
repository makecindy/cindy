import { describe, expect, it } from 'vitest';
import { alignmentTargets, modelGroupAlignmentFitsContext, modelGroupFitsContext, MODEL_GROUP_ALIGNMENT_WINDOW_MS, planModelGroupAlignment, type AlignmentTask } from '../alignmentCore.js';

const now = MODEL_GROUP_ALIGNMENT_WINDOW_MS * 3;
const sources = [{ key: 'a', weight: 1 }, { key: 'b', weight: 1 }];
const task = (id: string, overrides: Partial<AlignmentTask> = {}): AlignmentTask => ({
  id, source: 'a', activeAt: now - 1, running: false, pending: false, cacheExpired: false,
  contextTokens: 20, targets: [{ source: 'b', key: 'b-pick', accountOnly: false }], blocked: [],
  ...overrides,
});

describe('alignment context windows', () => {
  it.each([0, null, undefined, NaN, Infinity])('needs a known equal or larger window with unknown usage (%s)', usage => {
    expect(modelGroupAlignmentFitsContext(usage, 128_000, 24_000)).toBe(false);
    expect(modelGroupAlignmentFitsContext(usage, 128_000, 128_000)).toBe(true);
    expect(modelGroupAlignmentFitsContext(usage, 128_000, 200_000)).toBe(true);
    expect(modelGroupAlignmentFitsContext(usage, null, 200_000)).toBe(false);
    expect(modelGroupAlignmentFitsContext(usage, 128_000, null)).toBe(false);
  });

  it('keeps the existing headroom rule with known usage', () => {
    expect(modelGroupAlignmentFitsContext(20_000, 128_000, 24_000)).toBe(true);
    expect(modelGroupAlignmentFitsContext(24_000, 128_000, 24_000)).toBe(false);
  });
});

describe('model group distribution alignment', () => {
  it('uses largest remainders, stable route order for ties, and ignores weights when rotating', () => {
    const rows = [{ key: 'a', weight: 1 }, { key: 'b', weight: 3 }, { key: 'c', weight: 2 }];
    expect(alignmentTargets(rows, 8, 'weighted')).toEqual([1, 4, 3]);
    expect(alignmentTargets(rows, 8, 'rotate')).toEqual([3, 3, 2]);
    expect(alignmentTargets(rows, 1, 'weighted')).toEqual([0, 1, 0]);
  });

  it.each(['weighted', 'rotate'])('accepts either distribution of three tasks across equal shares in %s', strategy => {
    for (const onA of [1, 2]) {
      const rows = Array.from({ length: 3 }, (_, index) => task(String(index), { source: index < onA ? 'a' : 'b' }));
      const plan = planModelGroupAlignment(sources, rows, strategy, now);
      expect(plan.aligned).toBe(true);
      expect(plan.moves).toEqual([]);
      expect(plan.sources.map(({ projected }) => projected)).toEqual([onA, 3 - onA]);
    }
  });

  it('empties a zero-weight source even when the other shares are within bounds', () => {
    const plan = planModelGroupAlignment([{ key: 'a', weight: 0 }, sources[1]], [task('stranded')], 'weighted', now);
    expect(plan.moves.map(move => move.sessionId)).toEqual(['stranded']);
    expect(plan.sources.map(({ projected }) => projected)).toEqual([0, 1]);
  });

  it('counts recent assigned and unassigned tasks separately without a target in drain mode', () => {
    const plan = planModelGroupAlignment(sources, [
      task('from-b', { source: 'b' }), task('waiting', { source: null }),
      task('old', { activeAt: now - MODEL_GROUP_ALIGNMENT_WINDOW_MS - 1 }),
      task('cutoff', { activeAt: now - MODEL_GROUP_ALIGNMENT_WINDOW_MS }),
    ], 'drain', now);
    expect(plan).toEqual({
      total: 2, unassigned: 1, aligned: null, moves: [], blocked: [],
      sources: [{ key: 'a', actual: 0, projected: 0, target: null }, { key: 'b', actual: 1, projected: 1, target: null }],
    });
  });

  it('excludes activity exactly 24 hours ago or older and includes one millisecond inside', () => {
    const cutoff = now - MODEL_GROUP_ALIGNMENT_WINDOW_MS;
    const plan = planModelGroupAlignment(sources, [
      task('edge', { activeAt: cutoff }), task('old', { activeAt: cutoff - 1 }),
      task('inside', { activeAt: cutoff + 1 }),
    ], 'weighted', now);
    expect(plan.total).toBe(1);
    expect(plan.sources.map(item => item.actual)).toEqual([1, 0]);
  });

  it.each([
    ['expired cache', { cacheExpired: true }, {}],
    ['shorter conversation', { contextTokens: 19 }, {}],
    ['account-only change', { targets: [{ source: 'b', key: 'b-account', accountOnly: true }] }, {}],
  ] satisfies [string, Partial<AlignmentTask>, Partial<AlignmentTask>][])('prioritizes %s when only that factor differs', (_reason, better, worse) => {
    const plan = planModelGroupAlignment(sources, [
      task('a-worse', worse), task('z-better', better),
      task('running', { running: true }),
    ], 'rotate', now);
    expect(plan.moves.map(move => move.sessionId)).toEqual(['z-better']);
  });

  it('breaks equal costs by task id even when input order changes', () => {
    const rows = [task('b'), task('a'), task('running', { running: true })];
    const plan = planModelGroupAlignment(sources, rows, 'rotate', now);
    expect(plan.moves.map(move => move.sessionId)).toEqual(['a']);
    expect(planModelGroupAlignment(sources, rows.toReversed(), 'rotate', now)).toEqual(plan);
  });

  it('never allocates moves to a zero weight in the planner and explains impossibility', () => {
    const plan = planModelGroupAlignment([{ key: 'a', weight: 1 }, { key: 'b', weight: 0 }, { key: 'c', weight: 2 }],
      ['a0', 'a1', 'a2', 'a3'].map(id => task(id)), 'weighted', now);
    expect(plan.sources.map(item => item.target)).toEqual([1, 0, 3]);
    expect(plan.moves).toEqual([]);
    expect(plan.blocked).toContain('unavailable');
    expect(alignmentTargets([{ key: 'a', weight: 0 }], 4, 'weighted')).toEqual([0]);
  });

  it('moves only the fewest tasks to satisfy integral shares', () => {
    const rows = Array.from({ length: 8 }, (_, i) => task(String(i)));
    const plan = planModelGroupAlignment(sources, rows, 'rotate', now);
    expect(plan.aligned).toBe(false);
    expect(plan.sources.map(row => row.projected)).toEqual([4, 4]);
    expect(plan.moves).toHaveLength(4);
    const next = rows.map(row => plan.moves.some(move => move.sessionId === row.id) ? { ...row, source: 'b' } : row);
    const aligned = planModelGroupAlignment(sources, next, 'rotate', now);
    expect(aligned.aligned).toBe(true);
    expect(aligned.moves).toEqual([]);
  });

  it('protects pending tasks and ranks running tasks behind recently moved tasks', () => {
    const plan = planModelGroupAlignment(sources, [
      task('run', { running: true, cacheExpired: true, contextTokens: 1 }),
      task('pending', { pending: true, cacheExpired: true, contextTokens: 1 }),
      task('recent', { alignedAt: now - MODEL_GROUP_ALIGNMENT_WINDOW_MS + 1, cacheExpired: true, contextTokens: 1 }),
      task('warm', { contextTokens: 1 }),
      task('expired-long', { cacheExpired: true, contextTokens: 1000 }),
      task('expired-model', { cacheExpired: true, contextTokens: 100 }),
      task('expired-account', { cacheExpired: true, contextTokens: 100, targets: [{ source: 'b', key: 'account', accountOnly: true }] }),
      task('expired-short', { cacheExpired: true, contextTokens: 10, alignedAt: now - MODEL_GROUP_ALIGNMENT_WINDOW_MS }),
    ], 'rotate', now);
    expect(plan.moves.map(move => move.sessionId)).toEqual(['expired-short', 'expired-account', 'expired-model', 'expired-long']);
    expect(plan.blocked).toEqual([]);
  });

  it('uses recently adjusted tasks when needed to reach 2:5 from seven tasks on one source', () => {
    const plan = planModelGroupAlignment([{ key: 'a', weight: 1 }, { key: 'b', weight: 3 }], [
      task('shorter', { contextTokens: 12 }),
      task('expired', { cacheExpired: true, contextTokens: 40 }),
      task('longer', { contextTokens: 1_000 }),
      ...Array.from({ length: 4 }, (_, i) => task(`recent-${i}`, {
        alignedAt: now - 1, cacheExpired: true, contextTokens: i + 1,
      })),
    ], 'weighted', now);
    expect(plan.sources.map(row => row.projected)).toEqual([2, 5]);
    expect(plan.moves.map(move => move.sessionId)).toEqual(['expired', 'shorter', 'longer', 'recent-0', 'recent-1']);
  });

  it('schedules running tasks when every candidate is running', () => {
    const plan = planModelGroupAlignment(sources, Array.from({ length: 4 }, (_, i) => task(String(i), { running: true })), 'weighted', now);
    expect(plan.moves.map(move => move.sessionId)).toEqual(['0', '1']);
    expect(plan.blocked).toEqual([]);
  });

  it('preserves the task that can only go to one source when another task has several choices', () => {
    const from = [
      task('flexible', { contextTokens: 1, targets: ['b', 'c'].map(source => ({ source, key: source, accountOnly: false })) }),
      task('only-b'),
      task('run-1', { running: true }), task('run-2', { running: true }),
      task('at-b', { source: 'b', targets: [] }), task('at-c', { source: 'c', targets: [] }),
      task('at-a', { running: true }), task('at-a-2', { running: true }), task('at-b-2', { source: 'b', targets: [] }),
    ];
    const plan = planModelGroupAlignment([...sources, { key: 'c', weight: 1 }], from, 'rotate', now);
    expect(plan.moves).toEqual([
      { sessionId: 'flexible', from: 'a', to: 'c', targetKey: 'c' },
      { sessionId: 'only-b', from: 'a', to: 'b', targetKey: 'b-pick' },
    ]);
  });

  it('uses a balanced source as an intermediate when the direct target is too small', () => {
    const pool = [...sources, { key: 'c', weight: 1 }];
    const rows = [
      ...Array.from({ length: 6 }, (_, index) => task(`long-${index}`, {
        contextTokens: 100, blocked: [{ source: 'c', reason: 'context' }],
      })),
      ...Array.from({ length: 3 }, (_, index) => task(`short-${index}`, {
        source: 'b', targets: [{ source: 'c', key: 'c-pick', accountOnly: false }],
      })),
    ];
    const plan = planModelGroupAlignment(pool, rows, 'rotate', now);
    expect(plan.sources.map(item => item.projected)).toEqual([3, 3, 3]);
    expect(plan.moves.map(({ from, to }) => from + to).sort()).toEqual(['ab', 'ab', 'ab', 'bc', 'bc', 'bc']);
    expect(plan.blocked).toEqual([]);
  });

  it.each(['rotate', 'weighted'] as const)('drains the last task from a turned-off source in %s mode', strategy => {
    const pool = [{ key: 'a', weight: 10, retiring: true as const }, sources[1]];
    const plan = planModelGroupAlignment(pool, [task('last')], strategy, now);
    expect(plan.sources.map(item => [item.actual, item.target, item.projected])).toEqual([[1, 0, 0], [0, 0, 0]]);
    expect(plan.moves.map(item => [item.sessionId, item.to])).toEqual([['last', 'b']]);
  });

  it('moves running tasks off a closed source after idle and recently adjusted tasks', () => {
    const pool = [{ key: 'a', weight: 1, retiring: true as const }, { key: 'b', weight: 3 }];
    const plan = planModelGroupAlignment(pool, [
      task('recent', { alignedAt: now - 1 }), task('available'), task('running', { running: true }),
    ], 'weighted', now);
    expect(plan.moves.map(move => move.sessionId)).toEqual(['available', 'recent', 'running']);
    expect(plan.sources.map(source => source.projected)).toEqual([0, 0]);
  });

  it.each([['1', 31, 10], ['3', 35, 11], ['7', 39, 13]] as const)(
    'balances the %s-day activity separately from all 43 tasks on a disabled source',
    (window, recentCount, ratioMoves) => {
      const pool = [{ key: 'a', weight: 2 }, { key: 'b', weight: 1 }, { key: 'closed', weight: 1, retiring: true as const }];
      const targets = ['a', 'b'].map(source => ({ source, key: source, accountOnly: false }));
      const rows = [
        ...Array.from({ length: 39 }, (_, i) => task(`local-${i}`, {
          activeAt: now - (i < 31 ? 0 : i < 35 ? 2 : 5) * MODEL_GROUP_ALIGNMENT_WINDOW_MS - 1,
        })),
        ...Array.from({ length: 43 }, (_, i) => task(`closed-${i}`, {
          source: 'closed', targets, retiring: true, activeAt: now - (i === 0 ? 0 : i < 26 ? 5 : 8) * MODEL_GROUP_ALIGNMENT_WINDOW_MS - 1,
        })),
      ];
      const plan = planModelGroupAlignment(pool, rows, 'weighted', now, window);
      expect(plan.total).toBe(recentCount + 43);
      expect(plan.sources.map(source => source.actual)).toEqual([recentCount, 0, 43]);
      expect(plan.sources.map(source => source.projected)).toEqual([recentCount - ratioMoves, ratioMoves, 0]);
      expect(plan.moves.filter(move => move.from === 'a')).toHaveLength(ratioMoves);
      expect(plan.moves.filter(move => move.from === 'closed')).toHaveLength(43);
      const migration = plan.moves.filter(move => move.from === 'closed');
      expect(migration.filter(move => move.to === 'a')).toHaveLength(29);
      expect(migration.filter(move => move.to === 'b')).toHaveLength(14);
      expect(plan.blocked).toEqual([]);
    },
  );

  it('uses the new proportions among open sources and schedules nothing when all sources are closed', () => {
    const pool = [{ key: 'a', weight: 1, retiring: true as const }, { key: 'b', weight: 1 }, { key: 'c', weight: 3 }];
    const rows = Array.from({ length: 7 }, (_, index) => task(String(index), {
      targets: ['b', 'c'].map(source => ({ source, key: source, accountOnly: false })),
    }));
    const plan = planModelGroupAlignment(pool, rows, 'weighted', now);
    expect(plan.sources.map(source => source.projected)).toEqual([0, 0, 0]);
    expect(plan.moves.filter(move => move.to === 'b')).toHaveLength(2);
    const closed = pool.map(source => ({ ...source, retiring: true as const }));
    expect(planModelGroupAlignment(closed, rows, 'weighted', now).moves).toEqual([]);
  });

  it('reassigns a flexible retirement when another task can only move to its destination', () => {
    const pool = [...sources, { key: 'closed', weight: 1, retiring: true as const }];
    const a = { source: 'a', key: 'a-pick', accountOnly: false };
    const b = { source: 'b', key: 'b-pick', accountOnly: false };
    const plan = planModelGroupAlignment(pool, [
      task('flexible', { source: 'closed', targets: [a, b] }),
      task('constrained', { source: 'closed', contextTokens: 200, targets: [a], blocked: [{ source: 'b', reason: 'context' }] }),
    ], 'weighted', now);
    expect(plan.moves.map(move => [move.sessionId, move.to])).toEqual([['flexible', 'b'], ['constrained', 'a']]);
    expect(plan.blocked).toEqual([]);
  });

  it('keeps retiring moves within the integer shares when all targets are eligible', () => {
    const pool = [...sources, { key: 'c', weight: 4 }, { key: 'closed', weight: 1, retiring: true as const }];
    const targets = pool.slice(0, 3).map(({ key }) => ({ source: key, key, accountOnly: false }));
    const rows = Array.from({ length: 3 }, (_, index) => task(String(index), { source: 'closed', targets }));
    const plan = planModelGroupAlignment(pool, rows, 'weighted', now);
    expect(plan.moves.map(move => move.to).sort()).toEqual(['a', 'c', 'c']);
    expect(plan.blocked).toEqual([]);
  });

  it('still drains a closed source when context limits make the retirement shares impossible', () => {
    const pool = [...sources, { key: 'closed', weight: 1, retiring: true as const }];
    const rows = Array.from({ length: 3 }, (_, index) => task(String(index), {
      source: 'closed', blocked: [{ source: 'a', reason: 'context' }],
    }));
    const plan = planModelGroupAlignment(pool, rows, 'weighted', now);
    expect(plan.moves.map(move => move.to)).toEqual(['b', 'b', 'b']);
    expect(plan.blocked).toEqual([]);
  });

  it('counts pending disabled-source migrations and breaks weight ties in route order', () => {
    const pool = [...sources, { key: 'closed', weight: 1, retiring: true as const }];
    const rows = [
      task('pending', { currentSource: 'closed', source: 'a', retiring: true, pending: true }),
      task('first', { source: 'closed', targets: [
        { source: 'b', key: 'b-pick', accountOnly: false }, { source: 'a', key: 'a-pick', accountOnly: false },
      ] }),
      task('second', { source: 'closed', targets: [
        { source: 'b', key: 'b-pick', accountOnly: false }, { source: 'a', key: 'a-pick', accountOnly: false },
        { source: 'a', key: 'account-pick', accountOnly: true },
      ] }),
    ];
    const plan = planModelGroupAlignment(pool, rows, 'weighted', now);
    expect(plan.moves.map(move => [move.sessionId, move.to, move.targetKey])).toEqual([
      ['first', 'b', 'b-pick'], ['second', 'a', 'account-pick'],
    ]);
    expect(plan.sources.map(source => [source.actual, source.projected])).toEqual([[0, 0], [0, 0], [3, 0]]);
    expect(plan.blocked).toEqual([]);
  });

  it('uses a running task and explains why the remaining moves are infeasible', () => {
    const plan = planModelGroupAlignment(sources, [task('running', { running: true }),
      task('engine', { targets: [], blocked: [{ source: 'b', reason: 'engine' }] }),
      task('no-room', { targets: [], blocked: [{ source: 'b', reason: 'context' }] }),
      task('quota', { targets: [], blocked: [{ source: 'b', reason: 'unavailable' }] }),
    ], 'rotate', now);
    expect(plan.moves.map(move => move.sessionId)).toEqual(['running']);
    expect(plan.blocked).toEqual(['engine', 'context', 'unavailable']);
    expect(modelGroupFitsContext(100, 109)).toBe(false);
    expect(modelGroupFitsContext(100, 110)).toBe(false);
    expect(modelGroupFitsContext(100, 111)).toBe(true);
  });
});


function seeded(seed: number) {
  return (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 0x1_0000_0000 * limit);
  };
}

function minimumAlignmentCost(
  tasks: readonly AlignmentTask[], keys: readonly string[], actual: readonly number[], shares: readonly number[],
) {
  const counts = [...actual];
  let best = Infinity;
  function search(i: number, moves: number) {
    if (moves >= best) return;
    if (i === tasks.length) {
      if (counts.every((count, index) => count >= Math.floor(shares[index]) && count <= Math.ceil(shares[index]))) best = moves;
      return;
    }
    search(i + 1, moves);
    const item = tasks[i];
    const from = keys.indexOf(item.source ?? '');
    if (from < 0 || item.pending) return;
    for (const option of item.targets) {
      const to = keys.indexOf(option.source);
      if (to < 0 || to === from) continue;
      counts[from]--;
      counts[to]++;
      search(i + 1, moves + 1);
      counts[to]--;
      counts[from]++;
    }
  }
  search(0, 0);
  return best;
}

it('matches an exhaustive minimum over 400 reproducible distributions', () => {
  const random = seeded(0x18125);
  for (let sample = 0; sample < 400; sample++) {
    const pool = Array.from({ length: 2 + random(3) }, (_, index) => ({ key: String(index), weight: 1 + random(9), window: [24, 64, 128][random(3)] }));
    const keys = pool.map(source => source.key);
    const strategy = random(2) ? 'weighted' : 'rotate';
    const pinned = new Set<string>();
    const manual = new Set<string>();
    const rows = Array.from({ length: 4 + random(5) }, (_, index) => {
      const current = pool[random(pool.length)];
      const tokens = [0, 10, 45, 100][random(4)];
      const flags = random(13);
      const id = String(index);
      if (flags === 1) manual.add(id);
      if (flags === 2) pinned.add(id);
      const eligible = pool.filter(target => target !== current).map(target => ({
        target, suitable: (tokens ? target.window >= Math.ceil(tokens * 1.1) : target.window >= current.window) && random(3) > 0,
      }));
      return task(id, {
        source: flags === 3 ? null : current.key, running: flags === 4, pending: flags === 5,
        ...(flags === 6 ? { alignedAt: now - 1 } : {}),
        activeAt: flags === 7 ? now - MODEL_GROUP_ALIGNMENT_WINDOW_MS : now - 1,
        contextTokens: tokens, cacheExpired: random(2) === 1,
        targets: eligible.filter(item => item.suitable).map(({ target }) => ({ source: target.key, key: target.key, accountOnly: random(2) === 1 })),
        blocked: eligible.filter(item => !item.suitable).map(({ target }) => ({ source: target.key, reason: 'context' })),
      });
    });
    const input = rows.filter(item => !manual.has(item.id) && !pinned.has(item.id));
    const recent = input.filter(item => item.activeAt > now - MODEL_GROUP_ALIGNMENT_WINDOW_MS);
    const plan = planModelGroupAlignment(pool, input, strategy, now);
    expect(planModelGroupAlignment(pool, input, strategy, now), `seed 0x18125 case ${sample}`).toEqual(plan);
    expect(plan.total).toBe(recent.length);
    expect(plan.unassigned).toBe(recent.filter(item => !item.source).length);
    expect(new Set(plan.moves.map(move => move.sessionId)).size).toBe(plan.moves.length);
    const counts = pool.map(source => recent.filter(item => item.source === source.key).length);
    expect(counts).toEqual(plan.sources.map(item => item.actual));
    const assigned = counts.reduce((sum, count) => sum + count, 0);
    const weights = pool.map(source => strategy === 'rotate' ? 1 : source.weight);
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    const shares = weights.map(weight => weight * assigned / totalWeight);
    const optimal = minimumAlignmentCost(recent, keys, counts, shares);
    for (const move of plan.moves) {
      const item = recent.find(item => item.id === move.sessionId)!;
      expect(item).toBeDefined();
      expect(item.pending).toBe(false);
      expect(item.source).toBe(move.from);
      expect(item.targets).toContainEqual(expect.objectContaining({ source: move.to, key: move.targetKey }));
      counts[keys.indexOf(move.from)]--;
      counts[keys.indexOf(move.to)]++;
    }
    expect(counts).toEqual(plan.sources.map(item => item.projected));
    if (Number.isFinite(optimal)) {
      expect(plan.moves, `seed 0x18125 case ${sample}`).toHaveLength(optimal);
      expect(counts.every((count, index) => count >= Math.floor(shares[index]) && count <= Math.ceil(shares[index]))).toBe(true);
    } else {
      expect(plan.blocked, `seed 0x18125 case ${sample}`).not.toEqual([]);
    }
  }
});
