import { describe, expect, it, vi } from 'vitest';

import {
  hideWindowToWindowsTray,
  popUpWindowsTrayMenu,
  requestWindowsTrayQuit,
  type WindowsTrayMenuAnchor,
  type WindowsTrayMenuHost,
  type WindowsTrayMenuPopupDependencies,
  type WindowsTrayPopupMenu,
  type WindowsTrayWindow,
} from '../windowsTrayLifecycle';

/** Controllable BrowserWindow fake for fullscreen transition tests. */
function makeWindow(fullScreen: boolean): WindowsTrayWindow & {
  destroyed: boolean;
  emitLeaveFullScreen(): void;
} {
  let leaveFullScreenListener: (() => void) | null = null;
  return {
    destroyed: false,
    hide: vi.fn(),
    isDestroyed() {
      return this.destroyed;
    },
    isFullScreen: () => fullScreen,
    once: (_event, listener) => {
      leaveFullScreenListener = listener;
    },
    setFullScreen: vi.fn((next: boolean) => {
      fullScreen = next;
    }),
    emitLeaveFullScreen() {
      leaveFullScreenListener?.();
    },
  };
}

describe('Windows tray lifecycle', () => {
  it('hides a regular window immediately', () => {
    const window = makeWindow(false);

    hideWindowToWindowsTray(window);

    expect(window.hide).toHaveBeenCalledTimes(1);
    expect(window.setFullScreen).not.toHaveBeenCalled();
  });

  it('leaves fullscreen before hiding the window', () => {
    const window = makeWindow(true);

    hideWindowToWindowsTray(window);

    expect(window.setFullScreen).toHaveBeenCalledWith(false);
    expect(window.hide).not.toHaveBeenCalled();

    window.emitLeaveFullScreen();
    expect(window.hide).toHaveBeenCalledTimes(1);
  });

  it('does not hide a window destroyed during the fullscreen transition', () => {
    const window = makeWindow(true);

    hideWindowToWindowsTray(window);
    window.destroyed = true;
    window.emitLeaveFullScreen();

    expect(window.hide).not.toHaveBeenCalled();
  });

  it('quits without confirmation while no turn is active', () => {
    const confirmQuit = vi.fn(() => false);
    const quit = vi.fn();

    requestWindowsTrayQuit({ hasActiveTurn: () => false, confirmQuit, quit });

    expect(confirmQuit).not.toHaveBeenCalled();
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it('keeps the app open when active-turn confirmation is cancelled', () => {
    const quit = vi.fn();

    requestWindowsTrayQuit({ hasActiveTurn: () => true, confirmQuit: () => false, quit });

    expect(quit).not.toHaveBeenCalled();
  });

  it('quits after active-turn confirmation', () => {
    const quit = vi.fn();

    requestWindowsTrayQuit({ hasActiveTurn: () => true, confirmQuit: () => true, quit });

    expect(quit).toHaveBeenCalledTimes(1);
  });
});

/** Tray fake for the JS-driven menu popup (`setContextMenu` is deliberately unused). */
function makeTrayMenuHost(): WindowsTrayMenuHost & { destroyed: boolean } {
  return {
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
  };
}

type FakeMenu = WindowsTrayPopupMenu<FakeAnchorWindow> & { id: string };
type FakeAnchorWindow = { id: string };

function makePopupMenu(id: string): FakeMenu {
  return { id, popup: vi.fn() };
}

/** Foreground owner fake; `disposed` counts how often the per-popup window was released. */
function makeAnchor(id: string): WindowsTrayMenuAnchor<FakeAnchorWindow> & { disposed: number } {
  const anchor = {
    window: { id },
    disposed: 0,
    dispose: () => {
      anchor.disposed += 1;
    },
  };
  return anchor;
}

/** Production-shaped dependencies; individual tests override the branch under test. */
function makePopupDeps(
  overrides: Partial<WindowsTrayMenuPopupDependencies<FakeMenu, FakeAnchorWindow>> = {},
): WindowsTrayMenuPopupDependencies<FakeMenu, FakeAnchorWindow> & { activeMenus: Set<FakeMenu> } {
  const activeMenus = new Set<FakeMenu>();
  return {
    tray: makeTrayMenuHost(),
    menu: null,
    buildMenu: vi.fn(() => makePopupMenu('built')),
    retainMenu: vi.fn(),
    retainActiveMenu: (menu) => activeMenus.add(menu),
    releaseActiveMenu: (menu) => activeMenus.delete(menu),
    openAnchor: vi.fn(() => makeAnchor('anchor')),
    onAnchorError: vi.fn(),
    onUnavailable: vi.fn(),
    onError: vi.fn(),
    activeMenus,
    ...overrides,
  };
}

function lastPopupOptions(menu: FakeMenu): { window?: FakeAnchorWindow; callback(): void } {
  return vi.mocked(menu.popup).mock.calls.at(-1)![0];
}

describe('Windows tray menu popup', () => {
  it('builds the menu on first popup and keeps it referenced for the next one', () => {
    const built = makePopupMenu('built');
    let retained: FakeMenu | null = null;
    const deps = makePopupDeps({
      buildMenu: vi.fn(() => built),
      retainMenu: vi.fn((menu: FakeMenu) => {
        retained = menu;
      }),
    });

    expect(popUpWindowsTrayMenu(deps)).toBe(true);
    expect(deps.buildMenu).toHaveBeenCalledTimes(1);
    expect(retained).toBe(built);
    expect(deps.activeMenus.has(built)).toBe(true);
    lastPopupOptions(built).callback();
    expect(deps.activeMenus.has(built)).toBe(false);

    // 第二次右键复用同一个菜单对象。
    expect(popUpWindowsTrayMenu({ ...deps, menu: retained })).toBe(true);
    expect(deps.buildMenu).toHaveBeenCalledTimes(1);
    expect(built.popup).toHaveBeenCalledTimes(2);
  });

  // #14445: without a foreground owner the menu attaches to the hidden main window and
  // survives clicks on the desktop or another app. Each popup must be owned by a fresh
  // anchor, at the native cursor position (#1817: no coordinates), and the anchor must
  // be released exactly once when the menu closes so no hidden window is left behind.
  it('opens each menu on its own foreground anchor and releases it when the menu closes', () => {
    const menu = makePopupMenu('menu');
    const anchors = [makeAnchor('first'), makeAnchor('second')];
    const deps = makePopupDeps({
      menu,
      openAnchor: vi.fn(() => anchors.shift()!),
    });
    const [first, second] = anchors;

    popUpWindowsTrayMenu(deps);
    const firstOptions = lastPopupOptions(menu);
    expect(firstOptions.window).toBe(first.window);
    expect(firstOptions).not.toHaveProperty('x');
    expect(firstOptions).not.toHaveProperty('y');
    expect(first.disposed).toBe(0);

    // A repeated right-click while the first menu is still unwinding gets its own owner.
    popUpWindowsTrayMenu(deps);
    expect(lastPopupOptions(menu).window).toBe(second.window);

    firstOptions.callback();
    firstOptions.callback();
    expect(first.disposed).toBe(1);
    expect(second.disposed).toBe(0);
  });

  // #1817: the menu is the only Windows exit entry, so a failing anchor must not
  // suppress it — fall back to the previous owner-less popup.
  it('still opens the menu when the foreground anchor cannot be created', () => {
    const menu = makePopupMenu('menu');
    const failure = new Error('anchor window rejected');
    const deps = makePopupDeps({
      menu,
      openAnchor: () => {
        throw failure;
      },
    });

    expect(popUpWindowsTrayMenu(deps)).toBe(true);

    expect(deps.onAnchorError).toHaveBeenCalledWith(failure);
    expect(deps.onError).not.toHaveBeenCalled();
    expect(lastPopupOptions(menu)).toEqual({ callback: expect.any(Function) });
  });

  it('keeps an open menu alive while rebuilding after a language change', () => {
    const menus = [makePopupMenu('zh-CN'), makePopupMenu('en')];
    const opened = [...menus];
    const deps = makePopupDeps({
      buildMenu: vi.fn(() => menus.shift() ?? makePopupMenu('exhausted')),
    });

    popUpWindowsTrayMenu(deps);
    // invalidateWindowsTrayMenu() 把缓存置空后的下一次右键。
    popUpWindowsTrayMenu(deps);

    expect(deps.buildMenu).toHaveBeenCalledTimes(2);
    expect(deps.activeMenus.size).toBe(2);
    for (const menu of opened) lastPopupOptions(menu).callback();
    expect(deps.activeMenus.size).toBe(0);
  });

  it.each([
    ['no-tray', null],
    ['destroyed', Object.assign(makeTrayMenuHost(), { destroyed: true })],
  ] as const)('reports an unavailable tray icon (%s) without building a menu or anchor', (reason, tray) => {
    const deps = makePopupDeps({ tray });

    expect(popUpWindowsTrayMenu(deps)).toBe(false);

    expect(deps.onUnavailable).toHaveBeenCalledWith(reason);
    expect(deps.buildMenu).not.toHaveBeenCalled();
    expect(deps.openAnchor).not.toHaveBeenCalled();
  });

  it('surfaces a failing popup and releases its menu and anchor', () => {
    const failure = new Error('popup rejected by the shell');
    const menu = makePopupMenu('failing');
    menu.popup = vi.fn(() => {
      throw failure;
    });
    const anchor = makeAnchor('anchor');
    const deps = makePopupDeps({ menu, openAnchor: () => anchor });

    expect(popUpWindowsTrayMenu(deps)).toBe(false);

    expect(deps.onError).toHaveBeenCalledWith(failure);
    expect(deps.activeMenus.size).toBe(0);
    expect(anchor.disposed).toBe(1);
  });

  it('surfaces a failing menu build without creating an anchor window', () => {
    const failure = new Error('menu template rejected');
    const deps = makePopupDeps({
      buildMenu: () => {
        throw failure;
      },
    });

    expect(popUpWindowsTrayMenu(deps)).toBe(false);

    expect(deps.onError).toHaveBeenCalledWith(failure);
    expect(deps.openAnchor).not.toHaveBeenCalled();
  });
});
