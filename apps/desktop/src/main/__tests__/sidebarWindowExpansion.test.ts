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
  it('keeps the remembered growth when settling without an owned expansion', () => {
    const { win, native, area } = fixture();
    const controller = new SidebarWindowExpansion();
    controller.update(native, 400, area);
    expect(win.getBounds().width).toBe(1300);
    controller.update(native, 0, area);
    expect(win.getBounds().width).toBe(900);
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
  it('keeps drag and height while restoring standalone width, per window', () => {
    const a = fixture(); const b = fixture();
    const controller = new SidebarWindowExpansion();
    controller.update(a.native, 400, a.area);
    a.win.setBounds({ x: -1400, y: 90, width: 1200, height: 850 });
    controller.update(b.native, 0, b.area);
    controller.update(a.native, 0, a.area);
    expect(a.win.getBounds()).toEqual({ x: -1400, y: 90, width: 900, height: 850 });
    expect(b.win.setBounds).not.toHaveBeenCalled();
  });
  it('keeps standalone and expanded widths independent while preserving shared height and avoiding reverse shrink', () => {
    const { win, native, area } = fixture();
    const controller = new SidebarWindowExpansion();
    controller.update(native, 400, area);
    controller.update(native, 0, area);
    expect(win.getBounds()).toEqual({ x: -1600, y: 40, width: 900, height: 800 });
    controller.update(native, 600, area);
    expect(win.getBounds().width).toBe(1300);
    win.setBounds({ x: -1800, y: 40, width: 1400, height: 950 });
    controller.update(native, 0, area);
    expect(win.getBounds()).toEqual({ x: -1800, y: 40, width: 900, height: 950 });
    win.setBounds({ x: -1800, y: 40, width: 1100, height: 950 });
    controller.update(native, 500, area);
    expect(win.getBounds()).toEqual({ x: -1800, y: 40, width: 1400, height: 950 });
    controller.update(native, 0, area);
    expect(win.getBounds()).toEqual({ x: -1800, y: 40, width: 1100, height: 950 });
    win.setBounds({ x: -1800, y: 40, width: 1500, height: 950 });
    controller.update(native, 500, area);
    expect(win.getBounds()).toEqual({ x: -1800, y: 40, width: 1500, height: 950 });
    controller.update(native, 0, area);
    expect(win.getBounds()).toEqual({ x: -1800, y: 40, width: 1500, height: 950 });
    win.setBounds({ x: -1800, y: 40, width: 900, height: 950 });
    controller.update(native, 500, area);
    expect(win.getBounds()).toEqual({ x: -1800, y: 40, width: 1400, height: 950 });
  });
  it('does not shrink standalone width when shrinking while sidebar is open', () => {
    const { win, native, area } = fixture();
    const controller = new SidebarWindowExpansion();
    const saved = controller.persistenceView(native);
    controller.update(native, 400, area);
    win.setBounds({ x: -1600, y: 40, width: 1050, height: 700 });
    expect(saved.getBounds()).toEqual({ x: -1600, y: 40, width: 900, height: 700 });
    expect(controller.getStandaloneBounds(native)).toEqual({ x: -1600, y: 40, width: 900, height: 700 });
    controller.update(native, 0, area);
    expect(win.getBounds()).toEqual({ x: -1600, y: 40, width: 900, height: 700 });
    controller.update(native, 400, area);
    expect(win.getBounds()).toEqual({ x: -1600, y: 40, width: 1050, height: 700 });
    win.setBounds({ x: -1600, y: 40, width: 700, height: 680 });
    expect(saved.getBounds()).toEqual({ x: -1600, y: 40, width: 900, height: 680 });
    controller.update(native, 0, area);
    expect(win.getBounds()).toEqual({ x: -1600, y: 40, width: 900, height: 680 });
  });
  it('keeps remembered expanded width per window across display-edge clamps', () => {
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
    a.win.setBounds({ x: -1600, y: 40, width: 900, height: 800 });
    controller.update(a.native, 200, a.area);
    expect(a.win.getBounds().width).toBe(1500);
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
  it('excludes maximized and fullscreen geometry when reading standalone bounds', () => {
    const { win, native, area } = fixture();
    const controller = new SidebarWindowExpansion();
    const saved = controller.persistenceView(native);
    controller.update(native, 400, area);
    const normalWhileOpen = { x: -1600, y: 40, width: 1500, height: 860 };
    win.setBounds(normalWhileOpen);
    (win as Record<string, unknown>).getNormalBounds = () => ({ ...normalWhileOpen });
    win.isMaximized.mockReturnValue(true);
    win.setBounds({ ...area });
    expect(controller.getStandaloneBounds(native)).toEqual({ x: -1600, y: 40, width: 900, height: 860 });
    expect(saved.getBounds()).toEqual({ x: -1600, y: 40, width: 900, height: 860 });
    delete (win as Record<string, unknown>).getNormalBounds;
    win.isMaximized.mockReturnValue(false);
    win.isFullScreen.mockReturnValue(true);
    expect(controller.getStandaloneBounds(native)).toEqual({ x: -1600, y: 40, width: 900, height: 800 });
    expect(saved.getBounds()).toEqual({ x: -1600, y: 40, width: 900, height: 800 });
  });
  it('persists standalone width with live height and drag offset without cumulative drift', () => {
    const { win, native, area } = fixture();
    const controller = new SidebarWindowExpansion();
    const saved = controller.persistenceView(native);
    const before = win.getBounds();
    controller.update(native, 400, area);
    expect(saved.getBounds()).toEqual(before);
    win.setBounds({ ...win.getBounds(), width: 1500, height: 850 });
    expect(saved.getBounds()).toEqual({ ...before, width: 900, height: 850 });
    win.setBounds({ ...win.getBounds(), x: -1500, y: 90 });
    const draggedAndTall = { x: -1500, y: 90, width: 900, height: 850 };
    expect(saved.getBounds()).toEqual(draggedAndTall);
    controller.update(native, 0, area);
    expect(win.getBounds()).toEqual(draggedAndTall);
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
    win.setBounds({ x: -1919, y: 1, width: 1918, height: 1079 });
    expect(keeper.isMaximized()).toBe(true);
    expect(keeper.getBounds()).toEqual(before);
  });
  it('does not lock expanded width when opening had no room and still restores standalone width', () => {
    const { win, native, area } = fixture();
    win.setBounds({ x: -900, y: 40, width: 900, height: 800 });
    const controller = new SidebarWindowExpansion();
    expect(controller.update(native, 400, area)).toBe(0);
    controller.update(native, 0, area);
    win.setBounds({ x: -1600, y: 40, width: 900, height: 800 });
    expect(controller.update(native, 400, area)).toBe(400);
    expect(win.getBounds()).toEqual({ x: -1600, y: 40, width: 1300, height: 800 });
    win.setBounds({ x: -1200, y: 40, width: 1100, height: 860 });
    controller.update(native, 0, area);
    expect(win.getBounds()).toEqual({ x: -1200, y: 40, width: 900, height: 860 });
  });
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
    controller.update(native, 960, area);
    expect(win.getBounds()).toEqual(area);
    expect(keeper.isMaximized()).toBe(false);
    expect(keeper.getBounds()).toEqual(before);
    win.setBounds({ x: -1919, y: 1, width: 1918, height: 1079 });
    expect(keeper.isMaximized()).toBe(true);
    expect(keeper.getBounds()).toEqual(before);
  });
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
    currentArea = { x: 0, y: 0, width: 1280, height: 720 };
    win.setBounds({ x: 100, y: 200, width: 1100, height: 600 });
    const stored = keeper.getBounds();
    expect(stored).toEqual({ x: 100, y: 120, width: 900, height: 600 });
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
  it('keeps remembered expanded widths isolated across partner, group, and default scopes', () => {
    const { win, native, area } = fixture();
    win.setBounds({ x: -1600, y: 40, width: 800, height: 800 });
    const controller = new SidebarWindowExpansion();
    expect(controller.update(native, 361, area, undefined, 'partner')).toBe(361);
    expect(win.getBounds().width).toBe(1161);
    controller.update(native, 0, area, undefined, 'partner');
    expect(win.getBounds().width).toBe(800);
    expect(controller.update(native, 541, area, undefined, 'group')).toBe(541);
    expect(win.getBounds().width).toBe(1341);
    controller.update(native, 0, area, undefined, 'group');
    expect(win.getBounds().width).toBe(800);
    expect(controller.update(native, 361, area, undefined, 'partner')).toBe(361);
    expect(win.getBounds().width).toBe(1161);
    controller.update(native, 0, area, undefined, 'group');
    expect(win.getBounds().width).toBe(800);
    expect(controller.update(native, 541, area, undefined, 'group')).toBe(541);
    expect(win.getBounds().width).toBe(1341);
  });
  it('attributes native width changes to the scope active when resized instead of the scope at close', () => {
    const { win, native, area } = fixture();
    win.setBounds({ x: -1600, y: 40, width: 800, height: 800 });
    const controller = new SidebarWindowExpansion();
    controller.setScope(native, 'group');
    expect(win.setBounds).toHaveBeenCalledTimes(1);

    expect(controller.update(native, 361, area, undefined, 'partner')).toBe(361);
    expect(win.getBounds().width).toBe(1161);
    controller.update(native, 0, area, undefined, 'partner');
    expect(win.getBounds().width).toBe(800);

    expect(controller.update(native, 541, area, undefined, 'group')).toBe(541);
    expect(win.getBounds().width).toBe(1341);
    controller.update(native, 0, area, undefined, 'group');
    expect(win.getBounds().width).toBe(800);

    expect(controller.update(native, 361, area, undefined, 'partner')).toBe(361);
    expect(win.getBounds().width).toBe(1161);
    controller.setScope(native, 'group');
    win.setBounds({ x: -1600, y: 40, width: 1561, height: 800 });
    controller.recordUserResize(native);
    controller.setScope(native, 'partner');
    controller.update(native, 0, area, undefined, 'partner');
    expect(win.getBounds().width).toBe(800);

    expect(controller.update(native, 361, area, undefined, 'partner')).toBe(361);
    expect(win.getBounds().width).toBe(1161);
    controller.update(native, 0, area, undefined, 'partner');
    expect(win.getBounds().width).toBe(800);

    expect(controller.update(native, 541, area, undefined, 'group')).toBe(761);
    expect(win.getBounds().width).toBe(1561);
    controller.update(native, 0, area, undefined, 'group');
    expect(win.getBounds().width).toBe(800);

    expect(controller.update(native, 361, area, undefined, 'partner')).toBe(361);
    controller.setScope(native, 'group');
    win.setBounds({ x: -1600, y: 40, width: 1420, height: 800 });
    controller.setScope(native, 'partner');
    controller.update(native, 0, area, undefined, 'partner');
    expect(controller.update(native, 361, area, undefined, 'partner')).toBe(361);
    expect(win.getBounds().width).toBe(1161);
    controller.update(native, 0, area, undefined, 'partner');
    expect(controller.update(native, 541, area, undefined, 'group')).toBe(620);
    expect(win.getBounds().width).toBe(1420);
  });
});
