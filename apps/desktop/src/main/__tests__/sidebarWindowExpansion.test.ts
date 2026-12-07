/** Unit regression: SidebarWindowExpansion must preserve chat geometry across open/close,
 * display limits and restored windows. No prior controller covered this new native behavior;
 * minimal inputs are a 900px window, a bounded work area and a manual sidebar delta.
 */
import { describe, expect, it, vi } from 'vitest';
import type { BrowserWindow } from 'electron';
import { manageWindowStatePreservingNormalBounds, type PersistableWindow } from '../mainWindowWorkAreaBounds';
import { SidebarWindowExpansion } from '../sidebarWindowExpansion';

function fixture() {
  let bounds = { x: -1600, y: 40, width: 900, height: 800 };
  const win = {
    isDestroyed: () => false, isMinimized: () => false, isMaximized: vi.fn(() => false),
    isFullScreen: vi.fn(() => false), isSimpleFullScreen: () => false,
    getBounds: () => ({ ...bounds }),
    setBounds: vi.fn((next: typeof bounds) => { bounds = next; }),
  };
  return { win, native: win as unknown as BrowserWindow,
    area: { x: -1920, y: 0, width: 1920, height: 1080 } };
}

describe('sidebar window expansion', () => {
  // Bug: a session switch hides the sidebar without touching the window; the
  // forgotten expansion then kept persisting the old rect and blocked the next open.
  it('settles the live rect as the standalone base when navigation hides the sidebar', () => {
    const { win, native, area } = fixture();
    const controller = new SidebarWindowExpansion();
    controller.update(native, 400, area);
    expect(controller.persistenceView(native).getBounds().width).toBe(900);
    controller.settle(native);
    expect(win.getBounds().width).toBe(1300);
    expect(controller.persistenceView(native).getBounds().width).toBe(1300);
    expect(controller.persistenceView(native).getLiveBounds().width).toBe(1300);
    controller.update(native, 400, area);
    expect(win.getBounds().width).toBe(1600);
  });
  // 审查 P2：程序开→程序关之后右栏已不在这次展开名下，settle 只该把当前矩形当独立基线；
  // 把记住的增量一起删掉，用户随后拖宽那个被动面板时，下次用户开栏就会按新宽度长窗。
  it('keeps the remembered growth when settling without an owned expansion', () => {
    const { win, native, area } = fixture();
    const controller = new SidebarWindowExpansion();
    controller.update(native, 400, area);
    expect(win.getBounds().width).toBe(1300);
    // 程序收起：增量记 400，窗口回到 900。
    controller.update(native, 0, area);
    expect(win.getBounds().width).toBe(900);
    // 没有属于自己的展开，settle 不该忘掉那个 400。
    controller.settle(native);
    controller.update(native, 600, area);
    expect(win.getBounds().width).toBe(1300);
  });

  it('grows only to the current display edge and restores on close', () => {
    const { win, native, area } = fixture();
    const controller = new SidebarWindowExpansion();
    controller.update(native, 900, area);
    expect(win.getBounds()).toEqual({ x: -1600, y: 40, width: 1600, height: 800 });
    controller.update(native, 900, area);
    expect(win.setBounds).toHaveBeenCalledTimes(1);
    controller.update(native, 0, area);
    expect(win.getBounds().width).toBe(900);
  });
  // Unit regression: closing used to snap a window dragged or resized while open
  // back to its pre-open size/height. Preserve user drags, height, and manual width
  // edits while retracting only the expansion delta, per window.
  it('keeps drag, height, and manual width edits while retracting only expansion width, per window', () => {
    const a = fixture(); const b = fixture();
    const controller = new SidebarWindowExpansion();
    controller.update(a.native, 400, a.area);
    a.win.setBounds({ x: -1400, y: 90, width: 1200, height: 850 });
    controller.update(b.native, 0, b.area);
    controller.update(a.native, 0, a.area);
    expect(a.win.getBounds()).toEqual({ x: -1400, y: 90, width: 800, height: 850 });
    expect(b.win.setBounds).not.toHaveBeenCalled();
  });
  // 测试价值:
  // - 生产入口与可观察结果: SidebarWindowExpansion.update；验证「设置页调小 → 开侧栏 →
  //   拖大宽高 → 进设置收起 → 返回重开」链路保留用户宽高调整且不因独立态改宽在重开时反向缩窗。
  // - Bug／规则依据: desktop-development.md「侧边栏与主窗口几何」；社区反馈跨平台窗口来回跳动。
  // - 现有覆盖缺口: 旧用例断言打开期间宽高改动在收起时回退且重开回退到固定总宽。
  // - 最小失败输入: 800×500 开 400 侧栏后拖成 1600×900，收起后重开；及独立态拉到 1500 后再开侧栏。
  // - tier: unit（纯内存 Electron mock）。
  it('reuses the expansion delta across divider drags and preserves open/standalone resizes', () => {
    const { win, native, area } = fixture();
    const controller = new SidebarWindowExpansion();
    // Divider drag changes requested width 400 → 600; reopening still grows by 400.
    controller.update(native, 400, area);
    controller.update(native, 0, area);
    expect(win.getBounds()).toEqual({ x: -1600, y: 40, width: 900, height: 800 });
    controller.update(native, 600, area);
    expect(win.getBounds().width).toBe(1300);
    // Resizing wider and taller while open carries over across Settings (close) and return (reopen).
    win.setBounds({ x: -1800, y: 40, width: 1600, height: 950 });
    controller.update(native, 0, area);
    expect(win.getBounds()).toEqual({ x: -1800, y: 40, width: 1200, height: 950 });
    controller.update(native, 800, area);
    expect(win.getBounds()).toEqual({ x: -1800, y: 40, width: 1600, height: 950 });
    controller.update(native, 0, area);
    expect(win.getBounds()).toEqual({ x: -1800, y: 40, width: 1200, height: 950 });
    // Resizing wider while closed must never shrink the window when reopening; still clamped to room.
    win.setBounds({ x: -1800, y: 40, width: 1500, height: 950 });
    controller.update(native, 500, area);
    expect(win.getBounds()).toEqual({ x: -1800, y: 40, width: 1800, height: 950 });
    controller.update(native, 0, area);
    expect(win.getBounds()).toEqual({ x: -1800, y: 40, width: 1500, height: 950 });
  });
  it('clamps retracted width to the window minimum width when shrunk while open', () => {
    const { win, native, area } = fixture();
    (win as Record<string, unknown>).getMinimumSize = () => [800, 600];
    const controller = new SidebarWindowExpansion();
    const saved = controller.persistenceView(native);
    controller.update(native, 400, area);
    win.setBounds({ x: -1600, y: 40, width: 950, height: 700 });
    expect(saved.getBounds()).toEqual({ x: -1600, y: 40, width: 800, height: 700 });
    controller.update(native, 0, area);
    expect(win.getBounds()).toEqual({ x: -1600, y: 40, width: 800, height: 700 });
  });
  it('keeps remembered expanded width per window and respects the current display edge', () => {
    const a = fixture(); const b = fixture();
    const controller = new SidebarWindowExpansion();
    controller.update(a.native, 600, a.area);
    controller.update(a.native, 0, a.area);
    controller.update(b.native, 200, b.area);
    expect(b.win.getBounds().width).toBe(1100);
    a.win.setBounds({ x: -1200, y: 40, width: 900, height: 800 });
    controller.update(a.native, 200, a.area);
    expect(a.win.getBounds().width).toBe(1200);
    controller.update(a.native, 0, a.area);
    expect(a.win.getBounds()).toEqual({ x: -1200, y: 40, width: 900, height: 800 });
  });
  it('leaves maximized/fullscreen windows alone', () => {
    const { win, native, area } = fixture();
    const controller = new SidebarWindowExpansion();
    win.isMaximized.mockReturnValue(true);
    controller.update(native, 500, area);
    win.isMaximized.mockReturnValue(false);
    win.isFullScreen.mockReturnValue(true);
    controller.update(native, 500, area);
    expect(win.setBounds).not.toHaveBeenCalled();
  });
  // 测试价值:
  // - 生产入口与可观察结果: SidebarWindowExpansion.getStandaloneBounds + persistenceView；验证展开侧栏后
  //   窗口最大化或全屏时，独立窗口几何取普通态边界（getNormalBounds / 退化回 state.after）而非最大化／全屏矩形。
  // - Bug／规则依据: PR #15033 Codex P2；展开侧栏后最大化源窗开副窗不应复制 2160×1440 近满屏尺寸。
  // - 现有覆盖缺口: 此前未覆盖 expanded 状态下 isMaximized / isFullScreen 时读取 getStandaloneBounds 与 persistenceView。
  // - 最小失败输入: 900×800 展开 400 至 1300×800，随后最大化到 1920×1080 并调 getStandaloneBounds(win)。
  // - tier: unit（纯内存 Electron mock）。
  it('excludes maximized and fullscreen geometry when reading standalone bounds', () => {
    const { win, native, area } = fixture();
    const controller = new SidebarWindowExpansion();
    const saved = controller.persistenceView(native);
    controller.update(native, 400, area);
    // User resizes normal window to 1500×860, then maximizes to fill the display.
    const normalWhileOpen = { x: -1600, y: 40, width: 1500, height: 860 };
    win.setBounds(normalWhileOpen);
    (win as Record<string, unknown>).getNormalBounds = () => ({ ...normalWhileOpen });
    win.isMaximized.mockReturnValue(true);
    win.setBounds({ ...area });
    expect(controller.getStandaloneBounds(native)).toEqual({ x: -1600, y: 40, width: 1100, height: 860 });
    expect(saved.getBounds()).toEqual({ x: -1600, y: 40, width: 1100, height: 860 });
    // Without getNormalBounds (e.g. fullscreen fallback), fall back to pre-expansion geometry.
    delete (win as Record<string, unknown>).getNormalBounds;
    win.isMaximized.mockReturnValue(false);
    win.isFullScreen.mockReturnValue(true);
    expect(controller.getStandaloneBounds(native)).toEqual({ x: -1600, y: 40, width: 900, height: 800 });
    expect(saved.getBounds()).toEqual({ x: -1600, y: 40, width: 900, height: 800 });
  });
  // Unit regression: divider redistribution must not shift the close width, while
  // user resizes/drags while open persist identically on quit and close without drift.
  it('persists standalone edits and open-state resizes without cumulative geometry drift', () => {
    const { win, native, area } = fixture();
    const controller = new SidebarWindowExpansion();
    const saved = controller.persistenceView(native);
    const before = win.getBounds();
    controller.update(native, 400, area);
    expect(saved.getBounds()).toEqual(before);
    win.setBounds({ ...win.getBounds(), width: 1500, height: 850 });
    expect(saved.getBounds()).toEqual({ ...before, width: 1100, height: 850 });
    // Quitting after a drag + resize while open must persist the same rectangle closing returns to.
    win.setBounds({ ...win.getBounds(), x: -1500, y: 90 });
    const draggedAndResized = { x: -1500, y: 90, width: 1100, height: 850 };
    expect(saved.getBounds()).toEqual(draggedAndResized);
    controller.update(native, 0, area);
    expect(win.getBounds()).toEqual(draggedAndResized);
    const edited = { x: -1500, y: 60, width: 1000, height: 850 };
    win.setBounds(edited);
    expect(saved.getBounds()).toEqual(edited);
    controller.update(native, 500, area);
    expect(saved.getBounds()).toEqual(edited);
    controller.update(native, 0, area);
    expect(win.getBounds()).toEqual(edited);
  });
  it.each(['darwin', 'win32'] as const)('keeps the persisted baseline through a restart on %s', (platform) => {
    const { win, native, area } = fixture();
    const controller = new SidebarWindowExpansion();
    let keeper!: PersistableWindow;
    manageWindowStatePreservingNormalBounds(
      { manage: (view) => { keeper = view; } },
      controller.persistenceView(native),
      { getDisplayMatching: () => ({ bounds: area, workArea: area }) },
      platform,
    );
    const before = win.getBounds();
    win.setBounds.mockImplementation((next) => {
      // Native resize persistence must see the baseline even during setBounds.
      expect(keeper.getBounds()).toEqual(before);
      win.getBounds = () => ({ ...next });
    });
    controller.update(native, 400, area);
    const stored = keeper.getBounds();
    expect(stored).toEqual(before);
    const restarted = fixture();
    restarted.win.setBounds(stored);
    const fresh = new SidebarWindowExpansion();
    fresh.update(restarted.native, 600, area);
    fresh.update(restarted.native, 0, area);
    expect(restarted.win.getBounds()).toEqual(before);
  });
  // 测试价值:
  // - 生产入口与可观察结果: SidebarWindowExpansion.update + manageWindowStatePreservingNormalBounds；
  //   验证 setBounds 修改矩形后同步触发 resize 事件时，Windows 持久化视图仍记回独立宽度，后续贴满退出不会保存含侧栏的宽度。
  // - Bug／规则依据: PR #15033 Greptile P1；同步 resize 发生在 setBounds 返回前，state.after 若尚未登记目标矩形会少扣扩宽增量。
  // - 现有覆盖缺口: 此前 restart 用例在修改 bounds 之前校验 keeper.getBounds() 且未触发 resize 监听。
  // - 最小失败输入: 900×800 在 win32 展开 400，setBounds 先写 1300 再同步 emit resize，随后窗口贴满工作区读取 keeper.getBounds()。
  // - tier: unit（纯内存 Electron mock）。
  it('keeps the standalone normal bounds when setBounds synchronously emits resize on win32', () => {
    const { win, native, area } = fixture();
    const listeners = new Map<string, (() => void)[]>();
    (win as Record<string, unknown>).on = (event: string, listener: () => void) => {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return win;
    };
    const emit = (event: string) => { listeners.get(event)?.forEach((fn) => fn()); };
    const controller = new SidebarWindowExpansion();
    let keeper!: PersistableWindow;
    manageWindowStatePreservingNormalBounds(
      { manage: (view) => { keeper = view; } },
      controller.persistenceView(native),
      { getDisplayMatching: () => ({ bounds: area, workArea: area }) },
      'win32',
    );
    const before = win.getBounds();
    let live = before;
    win.getBounds = () => ({ ...live });
    win.setBounds.mockImplementation((next) => {
      live = { ...next };
      emit('resize');
    });
    controller.update(native, 400, area);
    expect(keeper.getBounds()).toEqual(before);
    // User then snaps the expanded window to fill the work area; saved normal bounds stay standalone.
    win.setBounds({ x: -1919, y: 1, width: 1918, height: 1079 });
    expect(keeper.isMaximized()).toBe(true);
    expect(keeper.getBounds()).toEqual(before);
  });
  it('keeps user-added width when opening had no space to expand', () => {
    const { win, native, area } = fixture();
    win.setBounds({ x: -900, y: 40, width: 900, height: 800 });
    const controller = new SidebarWindowExpansion();
    expect(controller.update(native, 400, area)).toBe(0);
    win.setBounds({ x: -1200, y: 40, width: 1100, height: 860 });
    controller.update(native, 0, area);
    expect(win.getBounds()).toEqual({ x: -1200, y: 40, width: 1100, height: 860 });
  });
  // Review regression: the baseline view must not hide a real work-area fill.
  it('still reports a Snap fill while open, but not its own expansion', () => {
    const { win, native, area } = fixture();
    win.setBounds({ x: -1920, y: 0, width: 960, height: 1080 });
    const controller = new SidebarWindowExpansion();
    let keeper!: PersistableWindow;
    manageWindowStatePreservingNormalBounds(
      { manage: (view) => { keeper = view; } },
      controller.persistenceView(native),
      { getDisplayMatching: () => ({ bounds: area, workArea: area }) },
      'win32',
    );
    const before = win.getBounds();
    // Full-height window at the left edge grows to the work-area edge by itself.
    controller.update(native, 960, area);
    expect(win.getBounds()).toEqual(area);
    expect(keeper.isMaximized()).toBe(false);
    expect(keeper.getBounds()).toEqual(before);
    // The user then snaps it to fill: that is a real maximize to restore.
    win.setBounds({ x: -1919, y: 1, width: 1918, height: 1079 });
    expect(keeper.isMaximized()).toBe(true);
    expect(keeper.getBounds()).toEqual(before);
  });
  // Unit regression (review #11077): quitting with a resized/dragged sidebar
  // open must persist exactly the close target. Existing tests only moved within
  // the display; y=450 with an 800px baseline exposes the missing clamp.
  it.each(['darwin', 'win32'] as const)('persists the same bounded target as closing on %s', (platform) => {
    const { win, native, area } = fixture();
    const controller = new SidebarWindowExpansion();
    let currentArea = area;
    const screenApi = {
      getPrimaryDisplay: () => ({ bounds: currentArea, workArea: currentArea }),
      getDisplayMatching: () => ({ bounds: currentArea, workArea: currentArea }),
    };
    let keeper!: PersistableWindow;
    manageWindowStatePreservingNormalBounds(
      { manage: (view) => { keeper = view; } },
      controller.persistenceView(native, screenApi), screenApi, platform,
    );
    controller.update(native, 400, area, screenApi);
    win.setBounds({ x: -1600, y: 600, width: 1300, height: 600 });
    expect(keeper.getBounds()).toEqual({ x: -1600, y: 480, width: 900, height: 600 });
    // Screen changes are read live by the saved view, not captured at startup.
    currentArea = { x: 0, y: 0, width: 1280, height: 720 };
    win.setBounds({ x: 100, y: 200, width: 1100, height: 600 });
    const stored = keeper.getBounds();
    expect(stored).toEqual({ x: 100, y: 120, width: 700, height: 600 });
    controller.update(native, 0, currentArea, screenApi);
    expect(win.getBounds()).toEqual(stored);
  });
  it('keeps a removed display off-screen rectangle inside the work area on close', () => {
    const { win, native, area } = fixture();
    const controller = new SidebarWindowExpansion();
    controller.update(native, 400, area);
    const remaining = { x: 0, y: 0, width: 1280, height: 720 };
    win.setBounds({ x: 100, y: 50, width: 1300, height: 700 });
    const screenApi = { getPrimaryDisplay: () => ({ bounds: remaining, workArea: remaining }),
      getDisplayMatching: () => ({ bounds: remaining, workArea: remaining }) };
    controller.update(native, 0, remaining, screenApi);
    const restored = win.getBounds();
    expect(restored.x).toBeGreaterThanOrEqual(0);
    expect(restored.x + restored.width).toBeLessThanOrEqual(1280);
    expect(restored.width).toBe(900);
    expect(restored.height).toBe(700);
  });
  it('stays on the connected display the window was dragged to', () => {
    const { win, native, area } = fixture();
    const controller = new SidebarWindowExpansion();
    controller.update(native, 400, area);
    const other = { x: 0, y: 0, width: 1920, height: 1080 };
    win.setBounds({ x: 300, y: 50, width: 1300, height: 700 });
    const screenApi = { getPrimaryDisplay: () => ({ bounds: area, workArea: area }),
      getDisplayMatching: (r: { x: number }) => { const d = r.x < 0 ? area : other; return { bounds: d, workArea: d }; } };
    controller.update(native, 0, other, screenApi);
    expect(win.getBounds()).toEqual({ x: 300, y: 50, width: 900, height: 700 });
  });
});
