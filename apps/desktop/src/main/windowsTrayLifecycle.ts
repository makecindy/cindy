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

/**
 * Menu surface used to let Electron choose the native cursor position.
 * Coordinates are never passed: Windows tray bounds are unreliable in the overflow flyout (#1817).
 */
export interface WindowsTrayPopupMenu<TWindow = unknown> {
  popup(options: { window?: TWindow; callback(): void }): void;
}

/**
 * Short-lived foreground owner for one tray menu run.
 *
 * Windows only closes a popup menu on an outside click when the menu's owner is the
 * foreground window (the same reason Electron's native tray popup calls
 * `SetForegroundWindow` first). Without an owner, `Menu.popup()` falls back to the
 * hidden main window, so the menu lingers over the desktop (#14445).
 */
export interface WindowsTrayMenuAnchor<TWindow> {
  readonly window: TWindow;
  /** Called once when the menu closes, or right away if the popup itself fails. */
  dispose(): void;
}

/** Dependencies for the JS-driven tray menu popup. */
export interface WindowsTrayMenuPopupDependencies<
  TMenu extends WindowsTrayPopupMenu<TWindow>,
  TWindow = unknown,
> {
  tray: WindowsTrayMenuHost | null;
  /** Cached menu, or null when it must be (re)built — callers drop it on language change. */
  menu: TMenu | null;
  buildMenu(): TMenu;
  /** Hands the menu back to the caller, which keeps it referenced for the next popup. */
  retainMenu(menu: TMenu): void;
  /** Keeps an open menu alive even if the cached menu is invalidated. */
  retainActiveMenu(menu: TMenu): void;
  releaseActiveMenu(menu: TMenu): void;
  /** Creates and activates the menu owner for this popup. */
  openAnchor(): WindowsTrayMenuAnchor<TWindow>;
  /** The anchor failed; the menu still opens, only outside-click dismissal is lost. */
  onAnchorError(error: unknown): void;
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
 * 也不要改回 `tray.popUpContextMenu()`:它在前台切换失败时会静默不弹(#1817)。
 * 这里自己准备前台 owner,owner 失败时菜单照常弹出,只是失去点外部关闭。
 */
export function popUpWindowsTrayMenu<TMenu extends WindowsTrayPopupMenu<TWindow>, TWindow = unknown>(
  deps: WindowsTrayMenuPopupDependencies<TMenu, TWindow>,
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
    const menu = deps.menu ?? deps.buildMenu();
    deps.retainMenu(menu);
    let anchor: WindowsTrayMenuAnchor<TWindow> | null = null;
    try {
      anchor = deps.openAnchor();
    } catch (error) {
      deps.onAnchorError(error);
    }
    let released = false;
    const releaseMenu = (): void => {
      if (released) return;
      released = true;
      deps.releaseActiveMenu(menu);
      anchor?.dispose();
    };
    deps.retainActiveMenu(menu);
    try {
      // Omit coordinates so Windows uses the native cursor position.
      menu.popup(anchor ? { window: anchor.window, callback: releaseMenu } : { callback: releaseMenu });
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
