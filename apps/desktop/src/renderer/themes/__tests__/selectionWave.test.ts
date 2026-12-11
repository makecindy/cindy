import { describe, expect, it } from 'vitest';
import { selectionStrokes } from '../selectionWave';

describe('selection strokes', () => {
  it('joins nested inline code fragments but preserves rows, columns and viewport clipping', () => {
    const box = (left: number, right: number, top: number, bottom: number) => ({ left, right, top, bottom });
    expect(selectionStrokes([
      box(-10, 20, 3, 18), box(36, 90, 3, 18), box(20, 38, 1, 21), box(21, 37, 4, 18),
      box(110, 140, 3, 18), box(0, 30, 23, 38), box(0, 30, 83, 98),
    ], box(0, 120, 0, 60))).toEqual([
      { left: 0, right: 90, y: 19 }, { left: 110, right: 120, y: 16 }, { left: 0, right: 30, y: 36 },
    ]);
  });
});
