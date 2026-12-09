import { describe, expect, it } from 'vitest';

import { computeTriggerRange, isPointerInTargetZone } from '../PanelDragPrototype';

describe('computeTriggerRange', () => {
  const LEFT = 800;
  const RIGHT = 1400;

  it('源在目标左侧 → 只内缩目标左边缘(共享边),右缘到底', () => {
    expect(computeTriggerRange(LEFT, RIGHT, true)).toEqual({ left: 812, right: 1400 });
  });

  it('源在目标右侧 → 只内缩目标右边缘(共享边),左缘到底', () => {
    expect(computeTriggerRange(LEFT, RIGHT, false)).toEqual({ left: 800, right: 1388 });
  });

  it('自定义余量生效', () => {
    expect(computeTriggerRange(LEFT, RIGHT, true, 50)).toEqual({ left: 850, right: 1400 });
  });
});

describe('isPointerInTargetZone', () => {
  const range = { left: 812, right: 1400 };

  it('区间内 → true(含两端)', () => {
    expect(isPointerInTargetZone(812, range)).toBe(true);
    expect(isPointerInTargetZone(1000, range)).toBe(true);
    expect(isPointerInTargetZone(1400, range)).toBe(true);
  });

  it('区间外 → false(共享边内缩生效:811 仍在目标矩形里但不点亮)', () => {
    expect(isPointerInTargetZone(811, range)).toBe(false);
    expect(isPointerInTargetZone(1401, range)).toBe(false);
    expect(isPointerInTargetZone(0, range)).toBe(false);
  });

  it('非法区间(right ≤ left)→ false,不抛错', () => {
    expect(isPointerInTargetZone(500, { left: 900, right: 800 })).toBe(false);
    expect(isPointerInTargetZone(700, { left: 700, right: 700 })).toBe(false);
  });
});
