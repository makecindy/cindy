export interface WindowsTrayWindow {
  hide(): void;
  isDestroyed(): boolean;
  isFullScreen(): boolean;
  once(event: 'leave-full-screen', listener: () => void): unknown;
  setFullScreen(fullScreen: boolean): void;
}

export interface WindowsTrayQuitDependencies {
  hasActiveTurn(): boolean;
  confirmQuit(): boolean;
  quit(): void;
}

export interface WindowsTrayMenuHost {
  isDestroyed(): boolean;
}

export interface WindowsTrayPopupMenu<TWindow = unknown> {
  popup(options: { window?: TWindow; callback(): void }): void;
}

export interface WindowsTrayMenuAnchor<TWindow> {
  readonly window: TWindow;
  dispose(): void;
}

export interface WindowsTrayMenuPopupDependencies<
  TMenu extends WindowsTrayPopupMenu<TWindow>,
  TWindow = unknown,
> {
  tray: WindowsTrayMenuHost | null;
  menu: TMenu | null;
  buildMenu(): TMenu;
  retainMenu(menu: TMenu): void;
  retainActiveMenu(menu: TMenu): void;
  releaseActiveMenu(menu: TMenu): void;
  openAnchor(): WindowsTrayMenuAnchor<TWindow>;
  onAnchorError(error: unknown): void;
  onUnavailable(reason: 'no-tray' | 'destroyed'): void;
  onError(error: unknown): void;
}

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

export function requestWindowsTrayQuit(deps: WindowsTrayQuitDependencies): void {
  if (deps.hasActiveTurn() && !deps.confirmQuit()) return;
  deps.quit();
}
