import { describe, expect, it, vi } from 'vitest';

import {
  hideWindowToWindowsTray,
  popUpWindowsTrayMenu,
  requestWindowsTrayQuit,
  type WindowsTrayMenuHost,
  type WindowsTrayMenuOwner,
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

function makeMenuOwner(): WindowsTrayMenuOwner {
  return {
    setAlwaysOnTop: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    hide: vi.fn(),
    isDestroyed: () => false,
  };
}

function makePopupMenu(id: string): WindowsTrayPopupMenu & { id: string } {
  return { id, popup: vi.fn(), closePopup: vi.fn() };
}

describe('Windows tray menu popup', () => {
  it('builds the menu on first popup and keeps it referenced for the next one', () => {
    const tray = makeTrayMenuHost();
    const owner = makeMenuOwner();
    const built = makePopupMenu('built');
    const buildMenu = vi.fn(() => built);
    let retained: typeof built | null = null;
    const activeMenus = new Set<WindowsTrayPopupMenu>();
    const retainMenu = vi.fn((menu: typeof built) => {
      retained = menu;
    });

    expect(
      popUpWindowsTrayMenu({
        tray,
        activeMenu: null,
        getOwner: () => owner,
        menu: retained,
        buildMenu,
        retainMenu,
        retainActiveMenu: (menu) => activeMenus.add(menu),
        releaseActiveMenu: (menu) => activeMenus.delete(menu),
        onUnavailable: vi.fn(),
        onError: vi.fn(),
      }),
    ).toBe(true);
    expect(buildMenu).toHaveBeenCalledTimes(1);
    expect(retained).toBe(built);
    expect(activeMenus.has(built)).toBe(true);
    const firstPopupOptions = vi.mocked(built.popup).mock.calls[0][0];
    expect(firstPopupOptions).toEqual({ window: owner, callback: expect.any(Function) });
    expect(owner.setAlwaysOnTop).toHaveBeenCalledWith(true, 'pop-up-menu');
    expect(owner.show).toHaveBeenCalledOnce();
    expect(owner.focus).toHaveBeenCalledOnce();
    expect(owner.hide).not.toHaveBeenCalled();
    expect(firstPopupOptions).not.toHaveProperty('x');
    expect(firstPopupOptions).not.toHaveProperty('y');
    firstPopupOptions.callback();
    expect(activeMenus.has(built)).toBe(false);
    expect(owner.hide).toHaveBeenCalledOnce();

    // 第二次右键复用同一个菜单对象。
    expect(
      popUpWindowsTrayMenu({
        tray,
        activeMenu: null,
        getOwner: () => owner,
        menu: retained,
        buildMenu,
        retainMenu,
        retainActiveMenu: (menu) => activeMenus.add(menu),
        releaseActiveMenu: (menu) => activeMenus.delete(menu),
        onUnavailable: vi.fn(),
        onError: vi.fn(),
      }),
    ).toBe(true);
    expect(buildMenu).toHaveBeenCalledTimes(1);
    expect(built.popup).toHaveBeenCalledTimes(2);
  });

  it('closes the active menu before opening a new language menu', () => {
    const tray = makeTrayMenuHost();
    const owner = makeMenuOwner();
    const oldMenu = makePopupMenu('zh-CN');
    const newMenu = makePopupMenu('en');
    const buildMenu = vi.fn(() => oldMenu);
    let retained: WindowsTrayPopupMenu | null = null;
    let active: WindowsTrayPopupMenu | null = null;
    const open = () => popUpWindowsTrayMenu({
      tray,
      activeMenu: active,
      getOwner: () => owner,
      menu: retained,
      buildMenu,
      retainMenu: (menu) => { retained = menu; },
      retainActiveMenu: (menu) => { active = menu; },
      releaseActiveMenu: (menu) => { if (active === menu) active = null; },
      onUnavailable: vi.fn(),
      onError: vi.fn(),
    });

    expect(open()).toBe(true);
    const closeOld = vi.mocked(oldMenu.popup).mock.calls[0][0].callback;
    vi.mocked(oldMenu.closePopup).mockImplementation(closeOld);
    // Language change invalidates the cache, not the active native menu.
    retained = null;
    buildMenu.mockReturnValue(newMenu);
    expect(active).toBe(oldMenu);
    expect(open()).toBe(true);
    expect(oldMenu.closePopup).toHaveBeenCalledOnce();
    expect(newMenu.popup).not.toHaveBeenCalled();
    expect(active).toBeNull();
    expect(owner.hide).toHaveBeenCalledOnce();

    expect(open()).toBe(true);
    expect(active).toBe(newMenu);
    expect(buildMenu).toHaveBeenCalledTimes(2);
    closeOld(); // Duplicate close callback must not hide the newer popup.
    expect(active).toBe(newMenu);
    expect(owner.hide).toHaveBeenCalledOnce();
    vi.mocked(newMenu.popup).mock.calls[0][0].callback();
    expect(active).toBeNull();
    expect(owner.hide).toHaveBeenCalledTimes(2);
  });

  it('reports a missing tray icon without building a menu', () => {
    const buildMenu = vi.fn(() => makePopupMenu('unused'));
    const onUnavailable = vi.fn();

    expect(
      popUpWindowsTrayMenu({
        tray: null,
        activeMenu: null,
        getOwner: makeMenuOwner,
        menu: null,
        buildMenu,
        retainMenu: vi.fn(),
        retainActiveMenu: vi.fn(),
        releaseActiveMenu: vi.fn(),
        onUnavailable,
        onError: vi.fn(),
      }),
    ).toBe(false);

    expect(onUnavailable).toHaveBeenCalledWith('no-tray');
    expect(buildMenu).not.toHaveBeenCalled();
  });

  it('reports a destroyed tray icon without building a menu', () => {
    const tray = makeTrayMenuHost();
    tray.destroyed = true;
    const buildMenu = vi.fn(() => makePopupMenu('unused'));
    const onUnavailable = vi.fn();

    expect(
      popUpWindowsTrayMenu({
        tray,
        activeMenu: null,
        getOwner: makeMenuOwner,
        menu: null,
        buildMenu,
        retainMenu: vi.fn(),
        retainActiveMenu: vi.fn(),
        releaseActiveMenu: vi.fn(),
        onUnavailable,
        onError: vi.fn(),
      }),
    ).toBe(false);

    expect(onUnavailable).toHaveBeenCalledWith('destroyed');
    expect(buildMenu).not.toHaveBeenCalled();
  });

  it('surfaces a failing popup instead of throwing into the tray event handler', () => {
    const tray = makeTrayMenuHost();
    const failure = new Error('popup rejected by the shell');
    const owner = makeMenuOwner();
    const menu = makePopupMenu('failing');
    menu.popup = vi.fn(() => {
      throw failure;
    });
    const onError = vi.fn();
    const retainActiveMenu = vi.fn();
    const releaseActiveMenu = vi.fn();

    expect(
      popUpWindowsTrayMenu({
        tray,
        activeMenu: null,
        getOwner: () => owner,
        menu: null,
        buildMenu: () => menu,
        retainMenu: vi.fn(),
        retainActiveMenu,
        releaseActiveMenu,
        onUnavailable: vi.fn(),
        onError,
      }),
    ).toBe(false);

    expect(onError).toHaveBeenCalledWith(failure);
    expect(retainActiveMenu).toHaveBeenCalledWith(menu);
    expect(releaseActiveMenu).toHaveBeenCalledWith(menu);
    expect(owner.hide).toHaveBeenCalledOnce();
  });

  it('surfaces a failing menu build', () => {
    const tray = makeTrayMenuHost();
    const failure = new Error('menu template rejected');
    const onError = vi.fn();

    expect(
      popUpWindowsTrayMenu({
        tray,
        activeMenu: null,
        getOwner: makeMenuOwner,
        menu: null,
        buildMenu: () => {
          throw failure;
        },
        retainMenu: vi.fn(),
        retainActiveMenu: vi.fn(),
        releaseActiveMenu: vi.fn(),
        onUnavailable: vi.fn(),
        onError,
      }),
    ).toBe(false);

    expect(onError).toHaveBeenCalledWith(failure);
  });
});
