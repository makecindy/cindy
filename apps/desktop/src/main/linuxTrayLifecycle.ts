/** Linux exposes its menu through StatusNotifierItem/DBus, not Windows right-click events. */
export interface LinuxTray<TMenu> {
  isDestroyed(): boolean;
  destroy(): void;
  setContextMenu(menu: TMenu): void;
  setToolTip(text: string): void;
  on(event: 'click', listener: () => void): unknown;
}

export interface LinuxTrayDependencies<TMenu> {
  createTray(): LinuxTray<TMenu>;
  buildMenu(): TMenu;
  /** Hover label: without it the StatusNotifierItem Title stays empty and panels show the icon id. */
  tooltip: string;
  showWindow(): void;
  /** Optional StatusNotifierWatcher host availability check; fails closed when false. */
  hasTrayHost?: () => boolean;
  /** Optional click handler (e.g. toggle quota overview); defaults to `showWindow`. */
  onClick?: () => void;
  onError(error: unknown): void;
}

/** Own one icon for the app lifetime; menu updates must be republished on Linux. */
export function createLinuxTrayController<TMenu>(deps: LinuxTrayDependencies<TMenu>) {
  let tray: LinuxTray<TMenu> | null = null;

  const dispose = (): void => {
    const previous = tray;
    tray = null;
    try {
      if (previous && !previous.isDestroyed()) previous.destroy();
    } catch (error) {
      deps.onError(error);
    }
  };

  return {
    isActive(): boolean {
      return Boolean(tray && !tray.isDestroyed());
    },
    ensure(): boolean {
      if (deps.hasTrayHost && !deps.hasTrayHost()) {
        if (tray) dispose();
        return false;
      }
      if (tray && !tray.isDestroyed()) return true;
      try {
        tray = deps.createTray();
        tray.setToolTip(deps.tooltip);
        tray.setContextMenu(deps.buildMenu());
        tray.on('click', () => (deps.onClick ? deps.onClick() : deps.showWindow()));
        return true;
      } catch (error) {
        dispose();
        deps.onError(error);
        return false;
      }
    },
    refreshMenu(): void {
      if (!tray || tray.isDestroyed()) return;
      try {
        tray.setContextMenu(deps.buildMenu());
      } catch (error) {
        deps.onError(error);
      }
    },
    dispose,
  };
}

export interface LinuxQuotaPanelLike {
  prewarm(): void;
  destroyWindow(): void;
  dispose(): void;
}

export interface LinuxQuotaPanelLifecycleDependencies<TPanel extends LinuxQuotaPanelLike> {
  isSupported(): boolean;
  isQuitting(): boolean;
  isTrayActive(): boolean;
  hasStatusNotifierHost(): boolean;
  hasLiveMainWindow(): boolean;
  createPanel(): TPanel;
  onPanelCreated(): void;
}

/**
 * Own the Linux quota overview panel alongside the main window's auxiliary
 * prewarm phase: panels created during startup wait for the post-reveal
 * prewarm signal, while panels created lazily after the tray host appears
 * prewarm immediately once the main window is ready.
 */
export function createLinuxQuotaPanelLifecycle<TPanel extends LinuxQuotaPanelLike>(
  deps: LinuxQuotaPanelLifecycleDependencies<TPanel>,
) {
  let panel: TPanel | null = null;
  let prewarmReady = false;

  return {
    get(): TPanel | null {
      return panel;
    },
    ensure(): TPanel | null {
      if (!deps.isSupported() || deps.isQuitting() || !deps.isTrayActive()) return null;
      if (!deps.hasStatusNotifierHost()) return null;
      if (panel) return panel;
      panel = deps.createPanel();
      deps.onPanelCreated();
      if (prewarmReady && deps.hasLiveMainWindow()) {
        panel.prewarm();
      }
      return panel;
    },
    markMainWindowPrewarmReady(): void {
      if (deps.isQuitting() || !deps.hasLiveMainWindow()) return;
      prewarmReady = true;
      panel?.prewarm();
    },
    onMainWindowClosed(): void {
      prewarmReady = false;
      panel?.destroyWindow();
    },
    dispose(): void {
      prewarmReady = false;
      const previous = panel;
      panel = null;
      previous?.dispose();
    },
  };
}
