/** BrowserWindow surface needed to leave fullscreen before hiding to the Windows tray. */
export interface WindowsTrayWindow {
  hide(): void;
  isDestroyed(): boolean;
  isFullScreen(): boolean;
  once(event: 'leave-full-screen', listener: () => void): unknown;
  setFullScreen(fullScreen: boolean): void;
}

/** Dependencies for applying the same active-turn protection to tray-menu quit. */
export interface WindowsTrayQuitDependencies {
  hasActiveTurn(): boolean;
  confirmQuit(): boolean;
  quit(): void;
}

/** Tray surface needed to confirm the JS-driven menu still has a live icon. */
export interface WindowsTrayMenuHost {
  isDestroyed(): boolean;
}

/** Focusable, renderer-free native window used only while a tray menu is open. */
export interface WindowsTrayMenuOwner {
  setAlwaysOnTop(flag: boolean, level: 'pop-up-menu'): void;
  show(): void;
  focus(): void;
  hide(): void;
  isDestroyed(): boolean;
}

/** Menu surface used to let Electron choose the native cursor position. */
export interface WindowsTrayPopupMenu<TOwner extends WindowsTrayMenuOwner = WindowsTrayMenuOwner> {
  popup(options: { window: TOwner; callback(): void }): void;
  closePopup(): void;
}

/** Dependencies for the JS-driven tray menu popup. */
export interface WindowsTrayMenuPopupDependencies<
  TOwner extends WindowsTrayMenuOwner,
  TMenu extends WindowsTrayPopupMenu<TOwner>,
> {
  tray: WindowsTrayMenuHost | null;
  activeMenu: TMenu | null;
  getOwner(): TOwner;
  /** Cached menu, or null when it must be (re)built — callers drop it on language change. */
  menu: TMenu | null;
  buildMenu(): TMenu;
  /** Hands the menu back to the caller, which keeps it referenced for the next popup. */
  retainMenu(menu: TMenu): void;
  /** Keeps an open menu alive even if the cached menu is invalidated. */
  retainActiveMenu(menu: TMenu): void;
  releaseActiveMenu(menu: TMenu): void;
  onUnavailable(reason: 'no-tray' | 'destroyed'): void;
  onError(error: unknown): void;
}

/**
 * Open the Windows tray menu ourselves on right-click.
 *
 * ⚠️ 不要改回 `tray.setContextMenu()`。那条路径把弹菜单整个交给 native 侧,
 * 一旦系统那次弹出失败,JS 侧既收不到事件也记不下日志,用户就只剩任务管理器可用。
 * 而且 `setContextMenu` 一旦设置,`right-click` 事件按设计不再 emit
 * (electron#5058,维护者明确说是预期行为),所以两种方式不能并存做双保险:
 * 设了它,这里的兜底就永远不会被触发。
 */
export function popUpWindowsTrayMenu<
  TOwner extends WindowsTrayMenuOwner,
  TMenu extends WindowsTrayPopupMenu<TOwner>,
>(
  deps: WindowsTrayMenuPopupDependencies<TOwner, TMenu>,
): boolean {
  const { tray } = deps;
  if (!tray) {
    deps.onUnavailable('no-tray');
    return false;
  }
  if (tray.isDestroyed()) {
    deps.onUnavailable('destroyed');
    return false;
  }

  try {
    // Do not open a second native runner while the first owns the focus.
    if (deps.activeMenu) {
      deps.activeMenu.closePopup();
      return true;
    }
    const menu = deps.menu ?? deps.buildMenu();
    deps.retainMenu(menu);
    const owner = deps.getOwner();
    let released = false;
    const releaseMenu = (): void => {
      if (released) return;
      released = true;
      deps.releaseActiveMenu(menu);
      if (!owner.isDestroyed()) {
        try {
          owner.hide();
        } catch (error) {
          deps.onError(error);
        }
      }
    };
    deps.retainActiveMenu(menu);
    try {
      // #14445: a hidden owner cannot reliably dismiss its native menu on Windows.
      // The menu-level z-order also keeps it above the taskbar after Win+D.
      owner.setAlwaysOnTop(true, 'pop-up-menu');
      owner.show();
      owner.focus();
      // Omit coordinates: keep Electron's native cursor positioning (#1817).
      menu.popup({ window: owner, callback: releaseMenu });
    } catch (error) {
      releaseMenu();
      throw error;
    }
    return true;
  } catch (error) {
    deps.onError(error);
    return false;
  }
}

/** Hide immediately, or wait for the native fullscreen transition to finish first. */
export function hideWindowToWindowsTray(window: WindowsTrayWindow): void {
  if (!window.isFullScreen()) {
    window.hide();
    return;
  }

  window.once('leave-full-screen', () => {
    if (!window.isDestroyed()) window.hide();
  });
  window.setFullScreen(false);
}

/** Quit directly while idle, but require explicit confirmation during an active turn. */
export function requestWindowsTrayQuit(deps: WindowsTrayQuitDependencies): void {
  if (deps.hasActiveTurn() && !deps.confirmQuit()) return;
  deps.quit();
}
