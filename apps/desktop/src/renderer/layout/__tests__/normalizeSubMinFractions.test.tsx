// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { createDefaultLayout, type Layout, type SplitNode } from '../../../shared/layoutTree';
import { normalizeSubMinFractions } from '../LayoutRoot';

function treeWithStarvedHello(): Layout {
  const layout = createDefaultLayout();
  const split = layout.content as SplitNode;
  split.children[0].fraction = 0.607;
  split.children[1].fraction = 0.281;
  split.children.splice(1, 0, {
    fraction: 0.112,
    node: { type: 'pane', id: 'demo-hello', panelKind: 'ghost:hello', minWidth: 240 },
  });
  return layout;
}

const allRegistered = () => true;

describe('normalizeSubMinFractions · 布局自愈(120px 兜底语义)', () => {
  it('份额低于 120px 兜底 → 抬到位,差额由 chat 捐出,总和仍为 1', () => {
    const avail = 900;
    const fixed = normalizeSubMinFractions(treeWithStarvedHello(), avail, allRegistered);
    expect(fixed).not.toBeNull();
    const children = (fixed!.content as SplitNode).children;
    expect(children[1].fraction * avail).toBeCloseTo(120, 5);
    expect(children[2].fraction).toBeCloseTo(0.281, 5);
    expect(children.reduce((s, c) => s + c.fraction, 0)).toBeCloseTo(1, 5);
    expect(children[0].fraction * avail).toBeGreaterThanOrEqual(400);
  });

  it('manifest minWidth(240)吃不饱但高于 120px 兜底 → 不自愈(自由拉语义)', () => {
    const avail = 1400;
    expect(normalizeSubMinFractions(treeWithStarvedHello(), avail, allRegistered)).toBeNull();
  });

  it('账本本来一致 → 返回 null(不写盘、不打扰)', () => {
    expect(normalizeSubMinFractions(createDefaultLayout(), 1400, allRegistered)).toBeNull();
  });

  it('chat 捐了就跌破自身最小宽 → 放弃自愈(极端小窗口交给渲染 clamp 兜底)', () => {
    const avail = 460;
    expect(normalizeSubMinFractions(treeWithStarvedHello(), avail, allRegistered)).toBeNull();
  });

  it('未注册(隐藏)的面板不参与自愈', () => {
    const avail = 900;
    const fixed = normalizeSubMinFractions(treeWithStarvedHello(), avail, (k) => k !== 'ghost:hello');
    expect(fixed).toBeNull();
  });

  describe('在场份额口径', () => {
    function treeWithResidue(rightFraction: number, residue: number): Layout {
      const layout = createDefaultLayout();
      const split = layout.content as SplitNode;
      split.children[0].fraction = 1 - rightFraction - residue;
      split.children[1].fraction = rightFraction;
      split.children.splice(1, 0, {
        fraction: residue,
        node: { type: 'pane', id: 'demo-gone', panelKind: 'ghost:gone', minWidth: 240 },
      });
      return layout;
    }
    const hideGone = (k: string) => k !== 'ghost:gone';

    it('账面吃不饱但画面够宽(隐藏残留吃掉了份额)→ 不误判、不写盘', () => {
      expect(normalizeSubMinFractions(treeWithResidue(0.12, 0.43), 900, hideGone)).toBeNull();
    });

    it('画面真的吃不饱 → 按在场份额抬到 120px,隐藏残留的份额一字不动', () => {
      const avail = 1400;
      const fixed = normalizeSubMinFractions(treeWithResidue(0.05, 0.4), avail, hideGone);
      expect(fixed).not.toBeNull();
      const children = (fixed!.content as SplitNode).children;
      const scale = children[0].fraction + children[2].fraction;
      expect((children[2].fraction / scale) * avail).toBeCloseTo(120, 5);
      expect(children[1].fraction).toBe(0.4);
      expect((children[0].fraction / scale) * avail).toBeGreaterThanOrEqual(400);
      expect(children.reduce((s, c) => s + c.fraction, 0)).toBeCloseTo(1, 5);
    });
  });
});
