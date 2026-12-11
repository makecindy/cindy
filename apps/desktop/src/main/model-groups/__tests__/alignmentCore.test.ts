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

  it('counts recent assigned and unassigned tasks separately without a target in drain mode', () => {
    const plan = planModelGroupAlignment(sources, [
      task('from-b', { source: 'b' }), task('waiting', { source: null }),
      task('old', { activeAt: now - MODEL_GROUP_ALIGNMENT_WINDOW_MS - 1 }),
      task('cutoff', { activeAt: now - MODEL_GROUP_ALIGNMENT_WINDOW_MS }),
    ], 'drain', now);
    expect(plan).toEqual({
      total: 3, unassigned: 1, aligned: null, moves: [], blocked: [],
      sources: [{ key: 'a', actual: 1, projected: 1, target: null }, { key: 'b', actual: 1, projected: 1, target: null }],
    });
  });

  it('moves only the fewest tasks to reach a one-task tolerance', () => {
    const rows = Array.from({ length: 8 }, (_, i) => task(String(i)));
    const plan = planModelGroupAlignment(sources, rows, 'rotate', now);
    expect(plan.aligned).toBe(false);
    expect(plan.sources.map(row => row.projected)).toEqual([5, 3]);
    expect(plan.moves).toHaveLength(3);
    const next = rows.map(row => plan.moves.some(move => move.sessionId === row.id) ? { ...row, source: 'b' } : row);
    const aligned = planModelGroupAlignment(sources, next, 'rotate', now);
    expect(aligned.aligned).toBe(true);
    expect(aligned.moves).toEqual([]);
  });

  it('excludes running, already pending and recently aligned tasks, and orders the remaining moves by cost', () => {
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
    expect(plan.moves.map(move => move.sessionId)).toEqual(['expired-short', 'expired-account', 'expired-model']);
    expect(plan.blocked).toEqual([]);
  });

  it('preserves the task that can only go to one source when another task has several choices', () => {
    const from = [
      task('flexible', { contextTokens: 1, targets: ['b', 'c'].map(source => ({ source, key: source, accountOnly: false })) }),
      task('only-b'),
      task('run-1', { running: true }), task('run-2', { running: true }),
      task('at-b', { source: 'b', targets: [] }), task('at-c', { source: 'c', targets: [] }),
      task('at-a', { running: true }), task('at-a-2', { running: true }), task('at-a-3', { running: true }),
    ];
    const plan = planModelGroupAlignment([...sources, { key: 'c', weight: 1 }], from, 'rotate', now);
    expect(plan.moves).toEqual([
      { sessionId: 'flexible', from: 'a', to: 'c', targetKey: 'c' },
      { sessionId: 'only-b', from: 'a', to: 'b', targetKey: 'b-pick' },
    ]);
  });

  it('explains infeasible alignment instead of using running tasks or a smaller window', () => {
    const plan = planModelGroupAlignment(sources, [task('running', { running: true }),
      task('engine', { targets: [], blocked: [{ source: 'b', reason: 'engine' }] }),
      task('no-room', { targets: [], blocked: [{ source: 'b', reason: 'context' }] }),
      task('quota', { targets: [], blocked: [{ source: 'b', reason: 'unavailable' }] }),
    ], 'rotate', now);
    expect(plan.moves).toEqual([]);
    expect(plan.blocked).toEqual(['running', 'engine', 'context', 'unavailable']);
    expect(modelGroupFitsContext(100, 109)).toBe(false);
    expect(modelGroupFitsContext(100, 110)).toBe(false);
    expect(modelGroupFitsContext(100, 111)).toBe(true);
  });
});
