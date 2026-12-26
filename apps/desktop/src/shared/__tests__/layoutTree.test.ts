import { describe, expect, it } from 'vitest';
import fc from 'fast-check';

import {
  coerceLayout,
  countPanelKind,
  createDefaultLayout,
  ensureTabGroupPane,
  findPaneById,
  findSplitChildByPanelKind,
  insertRootSplitPane,
  LAYOUT_SCHEMA_VERSION,
  MAX_TREE_DEPTH,
  MIN_SPLIT_CHILD_FRACTION,
  paneEdgeRelativeToChat,
  removeRootSplitPaneByKind,
  setPaneCollapsed,
  setSplitChildFraction,
  swapRootSplitChildrenByKind,
  TAB_GROUP_IDS,
  tabGroupIdFromPanelKind,
  tabGroupPanelKind,
  transferSplitFraction,
  transferSplitFractionRelay,
  validateLayout,
  walkPanes,
  type Layout,
  type LayoutNode,
  type PaneNode,
  type SplitNode,
} from '../layoutTree';

function makeLayout(mutate?: (l: Layout) => void): Layout {
  const layout = createDefaultLayout();
  mutate?.(layout);
  return layout;
}

describe('createDefaultLayout', () => {
  it('默认树通过校验', () => {
    expect(validateLayout(createDefaultLayout())).toEqual({ ok: true });
  });

  it('每次返回独立深拷贝(改一份不影响另一份)', () => {
    const a = createDefaultLayout();
    const b = createDefaultLayout();
    a.sidebar.collapsed = true;
    expect(b.sidebar.collapsed).toBeUndefined();
  });

  it('默认树形态 = 今天的三栏:sidebar 会话列表 + 内容区 chat/right 一刀竖切', () => {
    const layout = createDefaultLayout();
    expect(layout.sidebar.panelKind).toBe('session-list');
    expect(layout.sidebar.edge).toBe('left');
    const kinds = walkPanes(layout).map((p) => p.panelKind);
    expect(kinds).toEqual(['session-list', 'chat-main', 'right-tabs']);
  });
});

describe('validateLayout · 结构性不变量', () => {
  it('chat-main 缺失被拒', () => {
    const layout = makeLayout((l) => {
      (l.content as { children: { node: LayoutNode }[] }).children[0].node = {
        type: 'pane',
        id: 'not-chat',
        panelKind: 'right-tabs',
      };
    });
    const r = validateLayout(layout);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('chat-main');
  });

  it('chat-main 出现两次被拒', () => {
    const layout = makeLayout((l) => {
      (l.content as { children: { node: LayoutNode }[] }).children[1].node = {
        type: 'pane',
        id: 'chat2',
        panelKind: 'chat-main',
      };
    });
    expect(validateLayout(layout).ok).toBe(false);
  });

  it('未知 panelKind(未安装的意识)是合法树 —— 卸载意识绝不能毁掉整份布局', () => {
    const layout = makeLayout((l) => {
      (l.content as { children: { node: LayoutNode }[] }).children[1].node = {
        type: 'pane',
        id: 'weekly',
        panelKind: 'ghost:weekly-report',
      };
    });
    expect(validateLayout(layout)).toEqual({ ok: true });
  });

  it('session-list 出现在内容区被拒(只能是树外固定柱)', () => {
    const layout = makeLayout((l) => {
      (l.content as { children: { node: LayoutNode }[] }).children[1].node = {
        type: 'pane',
        id: 'sessions2',
        panelKind: 'session-list',
      };
    });
    expect(validateLayout(layout).ok).toBe(false);
  });

  it('chat-main 标记 collapsed 被拒(主区不可折叠)', () => {
    const layout = makeLayout((l) => {
      const chat = (l.content as { children: { node: LayoutNode }[] }).children[0].node as Extract<
        LayoutNode,
        { type: 'pane' }
      >;
      chat.collapsed = true;
    });
    expect(validateLayout(layout).ok).toBe(false);
  });

  it('split 少于 2 个 children 被拒', () => {
    const layout = makeLayout((l) => {
      (l.content as { children: unknown[] }).children.pop();
    });
    expect(validateLayout(layout).ok).toBe(false);
  });

  it('fraction 非正 / NaN 被拒', () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const layout = makeLayout((l) => {
        (l.content as { children: { fraction: number }[] }).children[0].fraction = bad;
      });
      expect(validateLayout(layout).ok, `fraction=${bad}`).toBe(false);
    }
  });

  it('split fractions 总和不为 1 被拒', () => {
    const layout = makeLayout((l) => {
      const children = (l.content as { children: { fraction: number }[] }).children;
      children[0].fraction = 0.9;
      children[1].fraction = 0.9;
    });
    expect(validateLayout(layout).ok).toBe(false);
  });

  it('节点 id 重复被拒', () => {
    const layout = makeLayout((l) => {
      (l.content as { children: { node: LayoutNode }[] }).children[1].node.id = 'chat';
    });
    expect(validateLayout(layout).ok).toBe(false);
  });

  it(`深度超过 ${MAX_TREE_DEPTH} 被拒`, () => {
    let node: LayoutNode = { type: 'pane', id: 'chat', panelKind: 'chat-main' };
    for (let i = 0; i < MAX_TREE_DEPTH + 1; i += 1) {
      node = {
        type: 'split',
        id: `s${i}`,
        direction: 'row',
        children: [
          { fraction: 0.5, node },
          { fraction: 0.5, node: { type: 'pane', id: `p${i}`, panelKind: 'right-tabs' } },
        ],
      };
    }
    const layout = makeLayout((l) => {
      l.content = node;
    });
    expect(validateLayout(layout).ok).toBe(false);
  });

  it('v1 float 非空被拒', () => {
    const layout = makeLayout((l) => {
      (l.float as unknown[]).push({
        id: 'f',
        panelKind: 'right-tabs',
        x: 0,
        y: 0,
        width: 1,
        height: 1,
      });
    });
    expect(validateLayout(layout).ok).toBe(false);
  });

  it('schemaVersion 不匹配被拒', () => {
    const layout = makeLayout((l) => {
      (l as { schemaVersion: number }).schemaVersion = 999;
    });
    expect(validateLayout(layout).ok).toBe(false);
  });
});

describe('coerceLayout · 垃圾进,默认树出,永不抛异常', () => {
  it.each([null, undefined, 42, 'garbage', [], {}, { schemaVersion: 1 }])(
    '非法输入 %j 回退默认树',
    (raw) => {
      const r = coerceLayout(raw);
      expect(r.fallback).toBe(true);
      expect(r.reason).toBeTruthy();
      expect(validateLayout(r.layout)).toEqual({ ok: true });
    },
  );

  it('循环引用不抛异常,回退默认树', () => {
    const circular: Record<string, unknown> = { schemaVersion: LAYOUT_SCHEMA_VERSION };
    circular.self = circular;
    expect(() => coerceLayout(circular)).not.toThrow();
    expect(coerceLayout(circular).fallback).toBe(true);
  });

  it('合法树原样通过(非 fallback),且与输入解耦(深拷贝)', () => {
    const input = createDefaultLayout();
    const r = coerceLayout(input);
    expect(r.fallback).toBe(false);
    expect(r.layout).toEqual(input);
    expect(r.layout).not.toBe(input);
  });

  it('含未安装意识面板的存档原样通过', () => {
    const input = makeLayout((l) => {
      (l.content as { children: { node: LayoutNode }[] }).children[1].node = {
        type: 'pane',
        id: 'weekly',
        panelKind: 'ghost:weekly-report',
      };
    });
    expect(coerceLayout(input).fallback).toBe(false);
  });
});

describe('walkPanes / findPaneById / countPanelKind', () => {
  it('遍历顺序:sidebar → content 深度优先', () => {
    const ids = walkPanes(createDefaultLayout()).map((p) => p.id);
    expect(ids).toEqual(['sessions', 'chat', 'right']);
  });

  it('findPaneById 命中与未命中', () => {
    const layout = createDefaultLayout();
    expect(findPaneById(layout, 'chat')?.panelKind).toBe('chat-main');
    expect(findPaneById(layout, 'nope')).toBeNull();
  });

  it('countPanelKind 统计整份布局', () => {
    const layout = createDefaultLayout();
    expect(countPanelKind(layout, 'chat-main')).toBe(1);
    expect(countPanelKind(layout, 'ghost:x')).toBe(0);
  });
});

describe('setPaneCollapsed', () => {
  it('折叠 right-tabs:返回新树,原树不动', () => {
    const layout = createDefaultLayout();
    const r = setPaneCollapsed(layout, 'right', true);
    expect(r.applied).toBe(true);
    expect(r.layout).not.toBe(layout);
    expect(findPaneById(r.layout, 'right')?.collapsed).toBe(true);
    expect(findPaneById(layout, 'right')?.collapsed).toBeUndefined();
  });

  it('折叠 sidebar(树外柱)同样可用', () => {
    const r = setPaneCollapsed(createDefaultLayout(), 'sessions', true);
    expect(r.applied).toBe(true);
    expect(r.layout.sidebar.collapsed).toBe(true);
  });

  it('折叠 chat-main 被拒:返回原引用 + applied=false', () => {
    const layout = createDefaultLayout();
    const r = setPaneCollapsed(layout, 'chat', true);
    expect(r.applied).toBe(false);
    expect(r.layout).toBe(layout);
    expect(r.reason).toContain('chat-main');
  });

  it('pane 不存在被拒', () => {
    const layout = createDefaultLayout();
    const r = setPaneCollapsed(layout, 'ghost', true);
    expect(r.applied).toBe(false);
    expect(r.layout).toBe(layout);
  });
});

describe('setSplitChildFraction', () => {
  it('设置后精确保持请求的 fraction,余量按比例分配给兄弟,原树不动', () => {
    const layout = createDefaultLayout();
    const r = setSplitChildFraction(layout, 'root', 0, 0.6);
    expect(r.applied).toBe(true);
    const children = (r.layout.content as { children: { fraction: number }[] }).children;
    const sum = children.reduce((acc, c) => acc + c.fraction, 0);
    expect(sum).toBeCloseTo(1);
    expect(children[0].fraction).toBeCloseTo(0.6);
    expect(children[1].fraction).toBeCloseTo(0.4);
    expect(
      (layout.content as { children: { fraction: number }[] }).children[0].fraction,
    ).toBeCloseTo(0.5);
  });

  it('split 不存在 / index 越界 / fraction 非法均被拒且返回原引用', () => {
    const layout = createDefaultLayout();
    expect(setSplitChildFraction(layout, 'ghost', 0, 0.5).applied).toBe(false);
    expect(setSplitChildFraction(layout, 'root', 9, 0.5).applied).toBe(false);
    expect(setSplitChildFraction(layout, 'root', 0.5, 0.5).applied).toBe(false);
    expect(setSplitChildFraction(layout, 'root', Number.NaN, 0.5).applied).toBe(false);
    expect(setSplitChildFraction(layout, 'root', 0, 0).applied).toBe(false);
    expect(setSplitChildFraction(layout, 'root', 0, Number.NaN).applied).toBe(false);
    expect(setSplitChildFraction(layout, 'root', 0, 1).applied).toBe(false);
    expect(setSplitChildFraction(layout, 'root', 0, 3).applied).toBe(false);
  });
});

describe('insertRootSplitPane / removeRootSplitPaneByKind(加装/卸载)', () => {
  it('插入第三块:份额等比让出、总和保持 1、原树不动', () => {
    const layout = createDefaultLayout();
    const r = insertRootSplitPane(
      layout,
      { id: 'demo-hello', panelKind: 'ghost:hello', minWidth: 240 },
      { index: 1, fraction: 0.2 },
    );
    expect(r.applied).toBe(true);
    const children = (
      r.layout.content as { children: { fraction: number; node: { panelKind: string } }[] }
    ).children;
    expect(children.map((c) => c.node.panelKind)).toEqual([
      'chat-main',
      'ghost:hello',
      'right-tabs',
    ]);
    expect(children.reduce((a, c) => a + c.fraction, 0)).toBeCloseTo(1);
    expect(children[1].fraction).toBeCloseTo(0.2);
    expect(validateLayout(r.layout)).toEqual({ ok: true });
    expect((layout.content as { children: unknown[] }).children.length).toBe(2);
  });

  it('index 越界夹取到末尾;fraction 夹取进 [0.05, 0.8]', () => {
    const layout = createDefaultLayout();
    const r = insertRootSplitPane(
      layout,
      { id: 'x', panelKind: 'ghost:x' },
      { index: 99, fraction: 5 },
    );
    expect(r.applied).toBe(true);
    const children = (
      r.layout.content as { children: { fraction: number; node: { panelKind: string } }[] }
    ).children;
    expect(children[2].node.panelKind).toBe('ghost:x');
    expect(children[2].fraction).toBeLessThanOrEqual(0.8);
  });

  it('id 与已有 pane 重复 → 出口校验拒绝,返回原树', () => {
    const layout = createDefaultLayout();
    const r = insertRootSplitPane(layout, { id: 'chat', panelKind: 'ghost:x' });
    expect(r.applied).toBe(false);
    expect(r.layout).toBe(layout);
  });

  it('卸载:移除目标并归一份额;round-trip 加装→卸载回到两块', () => {
    const layout = createDefaultLayout();
    const added = insertRootSplitPane(
      layout,
      { id: 'demo-hello', panelKind: 'ghost:hello' },
      { index: 1 },
    );
    const removed = removeRootSplitPaneByKind(added.layout, 'ghost:hello');
    expect(removed.applied).toBe(true);
    const children = (
      removed.layout.content as { children: { fraction: number; node: { panelKind: string } }[] }
    ).children;
    expect(children.map((c) => c.node.panelKind)).toEqual(['chat-main', 'right-tabs']);
    expect(children.reduce((a, c) => a + c.fraction, 0)).toBeCloseTo(1);
  });

  it('卸载拒绝:kind 不存在 / 移除后不足两块', () => {
    const layout = createDefaultLayout();
    expect(removeRootSplitPaneByKind(layout, 'ghost:ghost').applied).toBe(false);
    expect(removeRootSplitPaneByKind(layout, 'right-tabs').applied).toBe(false);
  });

  it('卸载 chat-main 被出口校验拒绝(即使块数足够)', () => {
    const layout = createDefaultLayout();
    const added = insertRootSplitPane(
      layout,
      { id: 'demo-hello', panelKind: 'ghost:hello' },
      { index: 1 },
    );
    const r = removeRootSplitPaneByKind(added.layout, 'chat-main');
    expect(r.applied).toBe(false);
  });
});

describe('swapRootSplitChildrenByKind(N 面板换位)', () => {
  it('三块中交换源与目标,fraction 随面板走,其余不动', () => {
    const layout = createDefaultLayout();
    const added = insertRootSplitPane(
      layout,
      { id: 'demo-hello', panelKind: 'ghost:hello' },
      { index: 1, fraction: 0.2 },
    );
    const r = swapRootSplitChildrenByKind(added.layout, 'chat-main', 'right-tabs');
    expect(r.applied).toBe(true);
    const children = (
      r.layout.content as { children: { fraction: number; node: { panelKind: string } }[] }
    ).children;
    expect(children.map((c) => c.node.panelKind)).toEqual([
      'right-tabs',
      'ghost:hello',
      'chat-main',
    ]);
    expect(children[1].fraction).toBeCloseTo(0.2);
    expect(validateLayout(r.layout)).toEqual({ ok: true });
  });

  it('kind 不存在 / 自己换自己 → 拒绝并返回原引用', () => {
    const layout = createDefaultLayout();
    expect(swapRootSplitChildrenByKind(layout, 'chat-main', 'ghost:ghost').applied).toBe(false);
    expect(swapRootSplitChildrenByKind(layout, 'chat-main', 'chat-main').applied).toBe(false);
  });
});

describe('ensureTabGroupPane(页签组按边插入)', () => {
  const kinds = (layout: Layout) =>
    (layout.content as SplitNode).children.map((c) =>
      c.node.type === 'pane' ? c.node.panelKind : `split:${c.node.direction}`,
    );

  it('left / right 插到根横排里聊天区的前 / 后,全体份额归一', () => {
    const left = ensureTabGroupPane(createDefaultLayout(), 'left');
    expect(left.applied).toBe(true);
    expect(kinds(left.layout)).toEqual(['tab-group:left', 'chat-main', 'right-tabs']);
    expect((left.layout.content as SplitNode).children[0].node.id).toBe('tab-group-left');
    expect(
      (left.layout.content as SplitNode).children.reduce((sum, c) => sum + c.fraction, 0),
    ).toBeCloseTo(1);
    expect(validateLayout(left.layout)).toEqual({ ok: true });

    const noRight = removeRootSplitPaneByKind(left.layout, 'right-tabs');
    const right = ensureTabGroupPane(noRight.layout, 'right');
    expect(right.applied).toBe(true);
    expect(kinds(right.layout)).toEqual(['tab-group:left', 'chat-main', 'right-tabs']);
  });

  it('top / bottom 把聊天区原地换成 chat-column 纵向分割,再次插入进同一列', () => {
    const bottom = ensureTabGroupPane(createDefaultLayout(), 'bottom');
    expect(bottom.applied).toBe(true);
    expect(kinds(bottom.layout)).toEqual(['split:column', 'right-tabs']);
    const column = (bottom.layout.content as SplitNode).children[0].node as SplitNode;
    expect(column.id).toBe('chat-column');
    expect(column.children.map((c) => (c.node as PaneNode).panelKind)).toEqual([
      'chat-main',
      'tab-group:bottom',
    ]);
    expect(validateLayout(bottom.layout)).toEqual({ ok: true });

    const top = ensureTabGroupPane(bottom.layout, 'top');
    expect(top.applied).toBe(true);
    const column2 = (top.layout.content as SplitNode).children[0].node as SplitNode;
    expect(column2.children.map((c) => (c.node as PaneNode).panelKind)).toEqual([
      'tab-group:top',
      'chat-main',
      'tab-group:bottom',
    ]);
    expect(column2.children.reduce((sum, c) => sum + c.fraction, 0)).toBeCloseTo(1);
    expect(validateLayout(top.layout)).toEqual({ ok: true });
  });

  it('组已在树里 → applied:false 且返回原引用;kind 映射双向一致', () => {
    const left = ensureTabGroupPane(createDefaultLayout(), 'left').layout;
    const again = ensureTabGroupPane(left, 'left');
    expect(again.applied).toBe(false);
    expect(again.layout).toBe(left);
    for (const id of TAB_GROUP_IDS) {
      expect(tabGroupIdFromPanelKind(tabGroupPanelKind(id))).toBe(id);
    }
    expect(tabGroupPanelKind('right')).toBe('right-tabs');
    expect(tabGroupIdFromPanelKind('chat-main')).toBeNull();
    expect(tabGroupIdFromPanelKind('tab-group:right')).toBeNull();
  });
});

describe('transferSplitFraction(缝把手拖宽提交)', () => {
  it('只动缝两侧邻居:from 减 to 增,第三方不受影响,总和保持 1', () => {
    const layout = createDefaultLayout();
    const added = insertRootSplitPane(
      layout,
      { id: 'demo-hello', panelKind: 'ghost:hello' },
      { index: 1, fraction: 0.2 },
    );
    const before = (added.layout.content as { children: { fraction: number }[] }).children.map(
      (c) => c.fraction,
    );
    const r = transferSplitFraction(added.layout, 'root', 1, 2, 0.1);
    expect(r.applied).toBe(true);
    const after = (r.layout.content as { children: { fraction: number }[] }).children.map(
      (c) => c.fraction,
    );
    expect(after[0]).toBeCloseTo(before[0]);
    expect(after[1]).toBeCloseTo(before[1] - 0.1);
    expect(after[2]).toBeCloseTo(before[2] + 0.1);
    expect(after.reduce((a, b) => a + b, 0)).toBeCloseTo(1);
    expect(validateLayout(r.layout)).toEqual({ ok: true });
  });

  it('转移导致任一侧低于 0.05 → 拒绝并返回原引用', () => {
    const layout = createDefaultLayout();
    expect(transferSplitFraction(layout, 'root', 0, 1, 0.48).applied).toBe(false);
    expect(transferSplitFraction(layout, 'root', 0, 1, 0.4).applied).toBe(true);
  });

  it('恰好夹到 0.05 下限的转移必须放行:浮点残差不得判成非法(否则松手回弹)', () => {
    const layout = createDefaultLayout();
    const children = (layout.content as SplitNode).children;
    children[0].fraction = 0.4589135021784424;
    children[1].fraction = 0.5410864978215576;
    const amount = children[0].fraction - 0.05;
    expect(children[0].fraction - amount).toBeLessThan(0.05);
    const r = transferSplitFraction(layout, 'root', 0, 1, amount);
    expect(r.applied).toBe(true);
    expect((r.layout.content as SplitNode).children[0].fraction).toBeCloseTo(0.05, 6);
    expect(validateLayout(r.layout)).toEqual({ ok: true });
  });

  it('低于下限的一侧可以被拖宽一点(只拒绝收窄,不拒绝走向合法)', () => {
    const atFloor = transferSplitFraction(createDefaultLayout(), 'root', 1, 0, 0.45).layout;
    const withLeft = ensureTabGroupPane(atFloor, 'left').layout;
    const children = (withLeft.content as SplitNode).children;
    const right = children.findIndex((c) => c.node.type === 'pane' && c.node.panelKind === 'right-tabs');
    const chat = children.findIndex((c) => c.node.type === 'pane' && c.node.panelKind === 'chat-main');
    expect(children[right].fraction).toBeLessThan(MIN_SPLIT_CHILD_FRACTION);
    const r = transferSplitFraction(withLeft, 'root', chat, right, 0.005);
    expect(r.applied).toBe(true);
    expect(transferSplitFraction(withLeft, 'root', right, chat, 0.001).applied).toBe(false);
  });

  it('非法入参(amount=0 / 同下标 / 越界 / split 不存在)全部拒绝', () => {
    const layout = createDefaultLayout();
    expect(transferSplitFraction(layout, 'root', 0, 1, 0).applied).toBe(false);
    expect(transferSplitFraction(layout, 'root', 1, 1, 0.1).applied).toBe(false);
    expect(transferSplitFraction(layout, 'root', 0, 9, 0.1).applied).toBe(false);
    expect(transferSplitFraction(layout, 'ghost', 0, 1, 0.1).applied).toBe(false);
  });

  it('显式下限按在场份额给：停放面板占着大树份额时仍能分账', () => {
    const layout = createDefaultLayout();
    (layout.content as SplitNode).children = [
      { fraction: 0.5533, node: { type: 'pane', id: 'ghost-canvas', panelKind: 'ghost:canvas' } },
      { fraction: 0.3451, node: { type: 'pane', id: 'tab-group-left', panelKind: 'tab-group:left' } },
      { fraction: 0.0515, node: { type: 'pane', id: 'chat', panelKind: 'chat-main' } },
      { fraction: 0.05, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
    ];
    expect(transferSplitFraction(layout, 'root', 3, 2, 0.014).applied).toBe(false);
    const r = transferSplitFraction(layout, 'root', 3, 2, 0.014, 0.05 * 0.1015);
    expect(r.applied).toBe(true);
    const children = (r.layout.content as SplitNode).children;
    expect(children[3].fraction).toBeCloseTo(0.036, 4);
    expect(children[2].fraction).toBeCloseTo(0.0655, 4);
    expect(children[0].fraction).toBeCloseTo(0.5533, 3);
    expect(validateLayout(r.layout)).toEqual({ ok: true });
  });
});

describe('transferSplitFractionRelay(压缩 chat 的多来源接力提交)', () => {
  function userTreeWithCollapsedRsb(): Layout {
    const layout = createDefaultLayout();
    const split = layout.content as SplitNode;
    split.children = [
      { fraction: 0.206, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
      { fraction: 0.122, node: { type: 'pane', id: 'ghost-pr', panelKind: 'ghost:pr' } },
      { fraction: 0.05, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
      { fraction: 0.622, node: { type: 'pane', id: 'ghost-canvas', panelKind: 'ghost:canvas' } },
    ];
    return layout;
  }

  it('主来源够用时与两方转移等价:只动 chat 与收方', () => {
    const layout = createDefaultLayout();
    const r = transferSplitFractionRelay(layout, 'root', [0], 1, 0.1);
    expect(r.applied).toBe(true);
    const fractions = (r.layout.content as SplitNode).children.map((c) => c.fraction);
    expect(fractions[0]).toBeCloseTo(0.4);
    expect(fractions[1]).toBeCloseTo(0.6);
    expect(validateLayout(r.layout)).toEqual({ ok: true });
  });

  it('主来源(已顶 0.05)不够:差额由后面的折叠兄弟接力,三方各保下限', () => {
    const layout = userTreeWithCollapsedRsb();
    const r = transferSplitFractionRelay(layout, 'root', [2, 0], 3, 0.0151);
    expect(r.applied).toBe(true);
    const fractions = (r.layout.content as SplitNode).children.map((c) => c.fraction);
    expect(fractions[2]).toBeCloseTo(0.05, 6);
    expect(fractions[0]).toBeCloseTo(0.206 - 0.0151, 6);
    expect(fractions[3]).toBeCloseTo(0.622 + 0.0151, 6);
    expect(fractions.reduce((a, b) => a + b, 0)).toBeCloseTo(1);
    expect(validateLayout(r.layout)).toEqual({ ok: true });
  });

  it('接力总额不够 → 整单拒绝并返回原引用(拖缝松手回弹的判据)', () => {
    const layout = userTreeWithCollapsedRsb();
    const r = transferSplitFractionRelay(layout, 'root', [2, 0], 3, 0.2);
    expect(r.applied).toBe(false);
    expect(r.layout).toBe(layout);
  });

  it('非法入参(空 sources / 收方在 sources 里 / 重复下标 / amount≤0 / 越界)全部拒绝', () => {
    const layout = userTreeWithCollapsedRsb();
    expect(transferSplitFractionRelay(layout, 'root', [], 3, 0.1).applied).toBe(false);
    expect(transferSplitFractionRelay(layout, 'root', [2, 3], 3, 0.1).applied).toBe(false);
    expect(transferSplitFractionRelay(layout, 'root', [0, 0], 3, 0.1).applied).toBe(false);
    expect(transferSplitFractionRelay(layout, 'root', [2], 3, 0).applied).toBe(false);
    expect(transferSplitFractionRelay(layout, 'root', [2], 3, -0.1).applied).toBe(false);
    expect(transferSplitFractionRelay(layout, 'root', [9], 3, 0.1).applied).toBe(false);
    expect(transferSplitFractionRelay(layout, 'root', [2], 9, 0.1).applied).toBe(false);
    expect(transferSplitFractionRelay(layout, 'nope', [2], 3, 0.1).applied).toBe(false);
  });
});

describe('findSplitChildByPanelKind', () => {
  it('默认树:按 kind 找到 right-tabs 的分割位置与 fraction', () => {
    const layout = createDefaultLayout();
    const ref = findSplitChildByPanelKind(layout, 'right-tabs');
    expect(ref).toEqual({ splitId: 'root', childIndex: 1, fraction: 0.5 });
  });

  it('children 顺序交换后仍能按 kind 找到(寻址与方位无关)', () => {
    const layout = createDefaultLayout();
    (layout.content as { children: unknown[] }).children.reverse();
    const ref = findSplitChildByPanelKind(layout, 'right-tabs');
    expect(ref).toEqual({ splitId: 'root', childIndex: 0, fraction: 0.5 });
  });

  it('嵌套分割:深度优先找到里层 split 中的目标', () => {
    const layout = createDefaultLayout();
    (layout as { content: unknown }).content = {
      type: 'split',
      id: 'root',
      direction: 'row',
      children: [
        {
          fraction: 0.5,
          node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 },
        },
        {
          fraction: 0.5,
          node: {
            type: 'split',
            id: 'inner',
            direction: 'column',
            children: [
              { fraction: 0.6, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
              { fraction: 0.4, node: { type: 'pane', id: 'extra', panelKind: 'ghost:demo' } },
            ],
          },
        },
      ],
    };
    const ref = findSplitChildByPanelKind(layout, 'right-tabs');
    expect(ref).toEqual({ splitId: 'inner', childIndex: 0, fraction: 0.6 });
  });

  it('kind 不在树里 / content 是单 pane → null', () => {
    const layout = createDefaultLayout();
    expect(findSplitChildByPanelKind(layout, 'ghost:ghost')).toBeNull();
    (layout as { content: unknown }).content = {
      type: 'pane',
      id: 'chat',
      panelKind: 'chat-main',
      minWidth: 400,
    };
    expect(findSplitChildByPanelKind(layout, 'right-tabs')).toBeNull();
    expect(findSplitChildByPanelKind(layout, 'session-list')).toBeNull();
  });
});

describe('paneEdgeRelativeToChat', () => {
  it('derives the side of a legacy docked panel relative to chat-main', () => {
    const base = createDefaultLayout();
    const left = insertRootSplitPane(base, { id: 'g1', panelKind: 'ghost:a' }, { index: 0 });
    const right = insertRootSplitPane(base, { id: 'g2', panelKind: 'ghost:b' }, { index: 2 });
    expect(paneEdgeRelativeToChat(left.layout, 'ghost:a')).toBe('left');
    expect(paneEdgeRelativeToChat(right.layout, 'ghost:b')).toBe('right');
    expect(paneEdgeRelativeToChat(base, 'right-tabs')).toBe('right');
    expect(paneEdgeRelativeToChat(base, 'ghost:missing')).toBeNull();

    const column = makeLayout((l) => {
      const root = l.content as SplitNode;
      const chat = root.children[0].node;
      root.children[0].node = {
        type: 'split',
        id: 'col',
        direction: 'column',
        children: [
          { fraction: 0.2, node: { type: 'pane', id: 'gt', panelKind: 'ghost:top' } },
          { fraction: 0.6, node: chat },
          { fraction: 0.2, node: { type: 'pane', id: 'gb', panelKind: 'ghost:bottom' } },
        ],
      };
    });
    expect(paneEdgeRelativeToChat(column, 'ghost:top')).toBe('top');
    expect(paneEdgeRelativeToChat(column, 'ghost:bottom')).toBe('bottom');
  });
});

describe('布局树操作的模型化性质', () => {
  type Op =
    | { kind: 'insert'; panelKind: number; index: number; fraction: number }
    | { kind: 'remove'; panelKind: number }
    | { kind: 'swap'; a: number; b: number }
    | { kind: 'ensure'; group: number }
    | { kind: 'set'; split: number; child: number; fraction: number }
    | { kind: 'transfer'; split: number; from: number; to: number; amount: number }
    | { kind: 'relay'; split: number; sources: number[]; to: number; amount: number }
    | { kind: 'collapse'; pane: number; collapsed: boolean };
  const KINDS = ['ghost:a', 'ghost:b', 'right-tabs', 'chat-main', 'tab-group:left', 'tab-group:top'];
  const fraction = fc.double({ min: 0, max: 1, noNaN: true });
  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({ kind: fc.constant('insert' as const), panelKind: fc.nat(KINDS.length - 1), index: fc.nat(6), fraction }),
    fc.record({ kind: fc.constant('remove' as const), panelKind: fc.nat(KINDS.length - 1) }),
    fc.record({ kind: fc.constant('swap' as const), a: fc.nat(KINDS.length - 1), b: fc.nat(KINDS.length - 1) }),
    fc.record({ kind: fc.constant('ensure' as const), group: fc.nat(TAB_GROUP_IDS.length - 1) }),
    fc.record({ kind: fc.constant('set' as const), split: fc.nat(3), child: fc.nat(5), fraction }),
    fc.record({ kind: fc.constant('transfer' as const), split: fc.nat(3), from: fc.nat(5), to: fc.nat(5), amount: fc.double({ min: -0.6, max: 0.6, noNaN: true }) }),
    fc.record({ kind: fc.constant('relay' as const), split: fc.nat(3), sources: fc.uniqueArray(fc.nat(5), { maxLength: 3 }), to: fc.nat(5), amount: fc.double({ min: 0, max: 0.6, noNaN: true }) }),
    fc.record({ kind: fc.constant('collapse' as const), pane: fc.nat(9), collapsed: fc.boolean() }),
  );
  const splitsOf = (node: LayoutNode, out: SplitNode[] = []): SplitNode[] => {
    if (node.type === 'split') {
      out.push(node);
      for (const child of node.children) splitsOf(child.node, out);
    }
    return out;
  };
  let nextId = 0;
  const apply = (layout: Layout, op: Op) => {
    const splits = splitsOf(layout.content);
    const splitId = (index: number) => splits[index % splits.length]?.id ?? 'root';
    switch (op.kind) {
      case 'insert':
        return insertRootSplitPane(layout, { id: `p${nextId++}`, panelKind: KINDS[op.panelKind]! }, { index: op.index, fraction: op.fraction });
      case 'remove':
        return removeRootSplitPaneByKind(layout, KINDS[op.panelKind]!);
      case 'swap':
        return swapRootSplitChildrenByKind(layout, KINDS[op.a]!, KINDS[op.b]!);
      case 'ensure':
        return ensureTabGroupPane(layout, TAB_GROUP_IDS[op.group]!);
      case 'set':
        return setSplitChildFraction(layout, splitId(op.split), op.child, op.fraction);
      case 'transfer':
        return transferSplitFraction(layout, splitId(op.split), op.from, op.to, op.amount);
      case 'relay':
        return transferSplitFractionRelay(layout, splitId(op.split), op.sources, op.to, op.amount);
      case 'collapse': {
        const panes = walkPanes(layout);
        return setPaneCollapsed(layout, panes[op.pane % panes.length]!.id, op.collapsed);
      }
    }
  };

  it('任意操作序列:树始终合法、不改输入、拒绝即原引用、份额精确归一、低于下限的一侧总能被拖宽', () => {
    fc.assert(
      fc.property(fc.array(opArb, { maxLength: 25, size: 'max' }), (ops) => {
        let layout = createDefaultLayout();
        for (const op of ops) {
          const before = JSON.stringify(layout);
          const result = apply(layout, op);
          expect(JSON.stringify(layout), 'input mutated').toBe(before);
          if (!result.applied) expect(result.layout).toBe(layout);
          expect(validateLayout(result.layout)).toEqual({ ok: true });
          expect(coerceLayout(JSON.parse(JSON.stringify(result.layout))).fallback).toBe(false);
          for (const split of splitsOf(result.layout.content)) {
            const sum = split.children.reduce((acc, child) => acc + child.fraction, 0);
            expect(Math.abs(sum - 1)).toBeLessThan(1e-9);
            split.children.forEach((child, index) => {
              if (child.fraction >= MIN_SPLIT_CHILD_FRACTION) return;
              const donor = split.children.findIndex((other, j) => j !== index && other.fraction - 0.001 >= MIN_SPLIT_CHILD_FRACTION);
              if (donor < 0) return;
              expect(transferSplitFraction(result.layout, split.id, donor, index, 0.001).applied, 'below-floor child cannot grow').toBe(true);
            });
          }
          layout = result.layout;
        }
      }),
      { seed: Number(process.env.INVARIANT_SEED ?? 0x4c40), numRuns: Number(process.env.INVARIANT_RUNS ?? 300) },
    );
  });
});
