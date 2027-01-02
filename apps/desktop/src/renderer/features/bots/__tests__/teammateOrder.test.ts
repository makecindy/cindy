import { describe, expect, it } from 'vitest';
import { moveTeammate, reconcileTeammates } from '../useTeammateOrder';

describe('manual teammate order', () => {
  const base = { pinned: ['x', 'y'], regular: ['a', 'b', 'c'] };
  const rows = (...keys: string[]) => keys.map(orderKey => ({ orderKey, pinned: false }));

  it('isolates pin partitions and rejects no-op or invalid targets', () => {
    expect(moveTeammate(base, 'a', 'b', false)).toBeNull();
    expect(moveTeammate(base, 'a', 'z', true)).toBeNull();
    expect(moveTeammate(base, 'a', 'x', false)).toBeNull();
    expect(moveTeammate(base, 'x', 'y', true)).toEqual({ ...base, pinned: ['y', 'x'] });
    expect(moveTeammate(base, 'c', 'a', false)).toEqual({ ...base, regular: ['c', 'a', 'b'] });
  });

  it('preserves absent identities through activity changes, appends newcomers and follows explicit pin changes', () => {
    const next = reconcileTeammates(rows('c', 'a', 'new'), base);
    expect(next.regular).toEqual(['a', 'b', 'c', 'new']);
    expect(reconcileTeammates(rows('new', 'b', 'c', 'a'), next)).toEqual(next);
    const pinned = reconcileTeammates([{ orderKey: 'b', pinned: true }], next);
    expect(pinned.pinned).toEqual(['b', 'x', 'y']);
    expect(pinned.regular).toEqual(['a', 'c', 'new']);
    expect(reconcileTeammates(rows('b'), pinned)).toEqual({ ...base, regular: ['a', 'c', 'new', 'b'] });
  });
});
