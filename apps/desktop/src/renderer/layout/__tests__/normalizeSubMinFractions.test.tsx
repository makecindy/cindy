// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { createDefaultLayout, type Layout, type SplitNode } from '../../../shared/layoutTree';
import { normalizeSubMinFractions } from '../LayoutRoot';

/**
 * chat 0.607 / hello 0.112 / right 0.281 —— 实测复现树。
 * 2026-07-09 语义修订(Lizi 定案"只有聊天区有硬下限"):非 chat 面板不再吃
 * manifest/树上的 minWidth,自愈只兜 120px 防拖丢底线;树上 minWidth 保留
 * 仅作注入初始宽参考,引擎不消费。
 */
function treeWithStarvedHello(): Layout {
  const layout = createDefaultLayout();
  const split = layout.content as SplitNode;
  split.children[0].fraction = 0.607; // chat
  split.children[1].fraction = 0.281; // right-tabs
  split.children.splice(1, 0, {
    fraction: 0.112,
    node: { type: 'pane', id: 'demo-hello', panelKind: 'ghost:hello', minWidth: 240 },
  });
  return layout;
}

const allRegistered = () => true;

describe('normalizeSubMinFractions · 布局自愈(right-tabs 320px / 其余 120px 兜底语义)', () => {
  it('份额低于最小宽兜底 → 抬到位,差额由 chat 捐出,总和仍为 1', () => {
    const avail = 1000; // hello 0.112×1000 = 112 < 120; right 0.35×1000 = 350 >= 320
    const layout = treeWithStarvedHello();
    const split = layout.content as SplitNode;
    split.children[0].fraction = 0.538;
    split.children[1].fraction = 0.112;
    split.children[2].fraction = 0.35;
    const fixed = normalizeSubMinFractions(layout, avail, allRegistered);
    expect(fixed).not.toBeNull();
    const children = (fixed!.content as SplitNode).children;
    expect(children[1].fraction * avail).toBeCloseTo(120, 5); // hello 恰好 120px 兜底宽
    expect(children[2].fraction).toBeCloseTo(0.35, 5); // 旁观者不动
    expect(children.reduce((s, c) => s + c.fraction, 0)).toBeCloseTo(1, 5);
    expect(children[0].fraction * avail).toBeGreaterThanOrEqual(400); // chat 仍够最小宽
  });

  it('manifest minWidth(240)吃不饱但高于 120px 兜底 → 不自愈(自由拉语义)', () => {
    const avail = 1400; // hello 0.112×1400=157:< 240 但 ≥ 120; right 0.281×1400=393 ≥ 320
    expect(normalizeSubMinFractions(treeWithStarvedHello(), avail, allRegistered)).toBeNull();
  });

  it('账本本来一致 → 返回 null(不写盘、不打扰)', () => {
    expect(normalizeSubMinFractions(createDefaultLayout(), 1400, allRegistered)).toBeNull();
  });

  it('chat 捐了就跌破自身最小宽 → 放弃自愈(极端小窗口交给渲染 clamp 兜底)', () => {
    const avail = 460; // hello 需抬至 0.261,chat 捐后 0.458×460 ≈ 211 < 400
    expect(normalizeSubMinFractions(treeWithStarvedHello(), avail, allRegistered)).toBeNull();
  });

  it('未注册(隐藏)的面板不参与自愈', () => {
    const avail = 1200; // right 在场份额 0.281/(0.607+0.281)=0.3164 → 380px ≥ 320; hello 隐藏不自愈
    const fixed = normalizeSubMinFractions(treeWithStarvedHello(), avail, (k) => k !== 'ghost:hello');
    expect(fixed).toBeNull();
  });

  /**
   * 在场份额口径(2026-07-29):隐藏 pane(卸载残留 / 抽离 / 气泡)占着的份额
   * 不算在在场面板头上 —— 判定和写回都按 `fraction / Σ在场 fraction`。
   */
  describe('在场份额口径', () => {
    /** chat + 已卸载残留(隐藏) + right。 */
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
      // right 账面 0.22×1000 = 220 < 320,但在场份额 0.22/0.57 = 0.386 → 386px ≥ 320,够宽。
      expect(normalizeSubMinFractions(treeWithResidue(0.22, 0.43), 1000, hideGone)).toBeNull();
    });

    it('画面真的吃不饱 → 按在场份额抬到 right-tabs 最小宽(320px),隐藏残留的份额一字不动', () => {
      const avail = 1400;
      const fixed = normalizeSubMinFractions(treeWithResidue(0.05, 0.4), avail, hideGone);
      expect(fixed).not.toBeNull();
      const children = (fixed!.content as SplitNode).children;
      const scale = children[0].fraction + children[2].fraction; // 在场两块
      expect((children[2].fraction / scale) * avail).toBeCloseTo(320, 5); // right-tabs 320px 最小宽
      expect(children[1].fraction).toBe(0.4); // 隐藏残留不被改写
      expect((children[0].fraction / scale) * avail).toBeGreaterThanOrEqual(400); // chat 仍够
      expect(children.reduce((s, c) => s + c.fraction, 0)).toBeCloseTo(1, 5);
    });
  });
});
