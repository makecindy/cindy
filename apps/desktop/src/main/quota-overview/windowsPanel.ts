import { app, ipcMain, screen, type BrowserWindow, type IpcMainEvent, type Rectangle } from 'electron';
import { TRAY_EVENT, TRAY_VIEW } from '../../shared/quotaTray.js';
import type { MenubarView } from '../../shared/menubarQuota.js';
import { focusMainWindow } from '../deepLink.js';
import { ResourceUsageWindowController } from '../resource-usage-window/controller.js';
import { createResourceUsageWindow } from '../resource-usage-window/window.js';
import { trackIsolatedRenderer } from '../lifecycle.js';
import { isTrustedAppRendererEvent, isTrustedAppRendererWindow } from '../security/trustedAppRenderer.js';
import { QuotaPanelController } from './panelController.js';
import { QUOTA_PANEL_DESIGN, quotaPanelWidth } from '../../shared/quotaPanelDesign.js';
import { sanitizeMenubarSettingsPatch } from '../menubar/settingsStore.js';
import { placeTrayCard } from './trayCardPlacement.js';

function withoutWindowAnimation(changeVisibility: () => void): void {
  const flag = 'wm-window-animations-disabled';
  if (app.commandLine.hasSwitch(flag)) return changeVisibility();
  app.commandLine.appendSwitch(flag);
  try {
    changeVisibility();
  } finally {
    app.commandLine.removeSwitch(flag);
  }
}

export function widestQuotaPanelTubes(view: MenubarView | null): number {
  if (!view || view.gate) return 0;
  const routing = view.routing;
  if (!routing) return view.sources.filter(source => source.fill !== null).length;
  const measured = (ids: readonly string[]) => ids.filter(id => routing.nodes[id]?.cell.fill !== null && routing.nodes[id]?.cell.fill !== undefined).length;
  let tubes = 0;
  for (const scope of routing.scopes) tubes = Math.max(tubes, measured(scope.nodeIds));
  for (const node of Object.values(routing.nodes)) tubes = Math.max(tubes, measured(node.childIds));
  return routing.allModels ? Math.max(tubes, 5) : tubes;
}

export class WindowsQuotaPanel {
  private window: BrowserWindow | null = null;
  private active = false;
  private preview = false;
  private pinned = false;
  private pendingHover?: NodeJS.Timeout;
  private hoverWatch?: NodeJS.Timeout;
  private anchor?: Rectangle;
  private openAnchor?: Rectangle;
  private contentHeight = 580;
  private readonly panel = new QuotaPanelController({
    publish: view => this.send(view),
    open: () => this.open(this.anchor),
  }, { openNewTask: () => this.openNewTask(), hoverCard: true });
  private readonly controller = new ResourceUsageWindowController({
    createWindow: () => this.createWindow(),
    isOpenSender: sender => sender === this.owner()?.webContents,
    resolveNativeTitle: () => 'Cindy',
    prewarmWork: false,
    onOpenWindowInvalidated: win => {
      if (this.window === win) {
        this.pinned = false;
        this.window = null;
        if (!this.preview) this.clearHover();
      }
    },
    onBeforeShow: win => this.position(win),
    showWindow: win => withoutWindowAnimation(() => {
      if (this.preview) {
        win.showInactive();
        win.moveTop();
      }
      else { win.show(); win.focus(); }
    }),
    hideWindow: win => withoutWindowAnimation(() => win.hide()),
    onActivityChanged: (win, active) => {
      if (this.active === active) return;
      this.active = active;
      if (active) {
        this.panel.start();
        this.send(this.panel.view);
        this.panel.handle({ type: 'panel', open: true });
      } else {
        if (win === this.window) {
          this.clearHover();
          this.openAnchor = undefined;
        }
        this.panel.handle({ type: 'panel', open: false });
      }
    },
    onUnavailable: () => {
      const wasPreview = this.preview;
      this.clearHover();
      this.openAnchor = undefined;
      if (wasPreview) this.controller.hideWithOwner();
      else focusMainWindow();
    },
  });

  constructor(
    private readonly owner: () => BrowserWindow | null,
    private readonly openNewTask: () => void,
    private readonly onEnabledChanged?: (enabled: boolean) => void,
  ) {
    ipcMain.on(TRAY_EVENT, this.onEvent);
  }

  get state() {
    return { available: true, enabled: this.panel.settings.enabled };
  }

  setEnabled(enabled: boolean) {
    if (this.panel.settings.enabled !== enabled) {
      this.panel.updateSettings({ enabled });
      if (this.panel.settings.enabled) {
        if (process.platform === 'linux') this.prewarm();
        else this.start();
      } else {
        this.destroyWindow();
        this.panel.stop();
      }
      this.onEnabledChanged?.(this.panel.settings.enabled);
    }
    return this.state;
  }

  start(): void {
    if (!this.panel.settings.enabled) return;
    this.panel.start();
  }

  prewarm(): void {
    if (!this.panel.settings.enabled) return;
    this.controller.prewarm();
    this.start();
  }

  destroyWindow(): void {
    this.clearHover();
    this.controller.destroyWindow();
  }

  hover(bounds: Rectangle, position: Electron.Point): void {
    if (!this.panel.settings.enabled || this.active || this.preview || this.pendingHover) return;
    const anchor = bounds.width && bounds.height && this.contains(bounds, position)
      ? bounds : { x: position.x - 8, y: position.y - 8, width: 16, height: 16 };
    this.pendingHover = setTimeout(() => {
      this.pendingHover = undefined;
      if (this.contains(anchor, screen.getCursorScreenPoint())) this.showHover(anchor);
    }, 100);
  }

  leaveTray(): void {
    this.cancelPendingHover();
    if (this.preview && !this.isLiveVisible()) this.dismiss();
  }

  private cancelPendingHover(): void {
    clearTimeout(this.pendingHover);
    this.pendingHover = undefined;
  }

  private isLiveVisible(win: BrowserWindow | null = this.window): win is BrowserWindow {
    return Boolean(win && !win.isDestroyed() && win.isVisible());
  }

  private showHover(anchor: Rectangle): void {
    this.preview = true;
    this.present(anchor);
    if (this.preview) this.watchHover(anchor);
  }

  private watchHover(anchor?: Rectangle): void {
    clearInterval(this.hoverWatch);
    let outsideSince = 0;
    this.hoverWatch = setInterval(() => {
      const cursor = screen.getCursorScreenPoint();
      const win = this.window;
      if ((anchor && this.contains(anchor, cursor)) || (this.isLiveVisible(win) && this.contains(win.getBounds(), cursor))) {
        outsideSince = 0;
      } else if (!outsideSince) outsideSince = Date.now();
      else if (Date.now() - outsideSince >= 350) this.dismiss();
    }, 120);
  }

  private contains(bounds: Rectangle, point: Electron.Point): boolean {
    return point.x >= bounds.x && point.x < bounds.x + bounds.width &&
      point.y >= bounds.y && point.y < bounds.y + bounds.height;
  }

  private clearHover(): void {
    this.cancelPendingHover();
    clearInterval(this.hoverWatch);
    this.hoverWatch = undefined;
    this.preview = false;
  }

  dismiss(): void {
    this.clearHover();
    this.openAnchor = undefined;
    this.controller.hideWithOwner();
  }

  open(anchor?: Rectangle): void {
    if (!this.panel.settings.enabled) return;
    this.clearHover();
    this.present(anchor);
  }

  toggle(anchor?: Rectangle): void {
    if (!this.panel.settings.enabled) return;
    if (this.active || this.isLiveVisible()) this.dismiss();
    else this.open(anchor);
  }

  private present(anchor?: Rectangle): void {
    const owner = this.owner();
    if (!owner || owner.isDestroyed()) {
      this.clearHover();
      this.openAnchor = undefined;
      focusMainWindow();
      return;
    }
    this.anchor = anchor;
    if (anchor?.width && anchor.height) {
      this.openAnchor = anchor;
    } else {
      const cursor = screen.getCursorScreenPoint();
      this.openAnchor = { x: cursor.x, y: cursor.y, width: 0, height: 0 };
    }
    this.controller.open(owner.webContents);
  }

  dispose(): void {
    this.clearHover();
    ipcMain.removeListener(TRAY_EVENT, this.onEvent);
    this.controller.dispose();
    this.panel.stop();
  }

  private send(view: MenubarView | null): void {
    if (this.window && isTrustedAppRendererWindow(this.window)) {
      this.position(this.window);
      this.window.webContents.send(TRAY_VIEW, view, process.platform === 'win32' ? this.pinned : undefined);
    }
  }

  private readonly onEvent = (event: IpcMainEvent, action: unknown, id: unknown, value: unknown) => {
    const win = this.window;
    if (!win || win.isDestroyed() || event.sender !== win.webContents || !isTrustedAppRendererEvent(event)) return;
    if (action === 'ready') {
      this.controller.markRendererReady(event.sender);
      this.send(this.panel.view);
    } else if (action === 'painted') {
      this.controller.markPresentationReady(event.sender);
    } else if (action === 'resize' && typeof id === 'number' && Number.isFinite(id) && id > 0) {
      this.contentHeight = Math.max(160, Math.min(Math.ceil(id), 5000));
      this.position(win);
    } else if (win.isVisible()) {
      if (action === 'set-pinned' && process.platform === 'win32' && typeof id === 'boolean' && id !== this.pinned) {
        this.clearHover();
        this.pinned = id;
        if (!id) this.watchHover(this.openAnchor);
        win.webContents.send(TRAY_VIEW, this.panel.view, this.pinned);
      } else if (action === 'open-app') {
        this.controller.hideWithOwner();
        this.panel.handle({ type: 'open-app' });
      } else if (action === 'refresh') {
        this.panel.handle({ type: 'refresh' });
      } else if (action === 'settings' && this.panel.view && !this.panel.view.gate) {
        const patch = sanitizeMenubarSettingsPatch(id);
        delete patch.enabled;
        delete patch.statusText;
        this.panel.handle({ type: 'settings', patch });
      } else if (action === 'source-visibility' && typeof id === 'string' && typeof value === 'boolean') {
        this.panel.handle({ type: action, id, visible: value });
      } else if (action === 'source-move' && typeof id === 'string' && (value === 1 || value === -1)) {
        this.panel.handle({ type: action, id, offset: value });
      } else if (action === 'detail-action' && typeof id === 'string' && this.panel.view?.details[id]) {
        this.panel.handle({ type: 'detail-action', sourceId: id });
        this.dismiss();
      } else if (action === 'open-provider-settings' || action === 'open-device-management') {
        this.panel.handle({ type: action });
        this.dismiss();
      } else if (action === 'open-session' && typeof id === 'string') {
        const view = this.panel.view;
        if (!view || view.gate || !(view.activities?.some(row => row.sessionId === id) ||
          view.tasks.some(row => row.sessionId === id))) return;
        this.panel.handle({ type: 'open-session', sessionId: id });
        this.controller.hideWithOwner();
      }
    }
  };

  private createWindow(): BrowserWindow {
    const win = createResourceUsageWindow(undefined, {
      title: 'Cindy', preload: 'quotaTrayPreload.js', query: 'quotaTray', hash: '/quota-tray',
      width: 360, height: 516, minWidth: 1, minHeight: 1, transparent: true, register: () => {},
    });
    trackIsolatedRenderer(win.webContents, 'Windows quota panel');
    this.window = win;
    win.setSkipTaskbar(true);
    win.setAlwaysOnTop(true, 'pop-up-menu');
    win.setResizable(false);
    win.on('focus', () => this.clearHover());
    win.on('hide', () => {
      if (win !== this.window) return;
      this.pinned = false;
      this.openAnchor = undefined;
      this.controller.resetPresentation();
    });
    win.on('blur', () => {
      if (!this.pinned && this.isLiveVisible(win) && !win.isFocused()) this.controller.hideWithOwner();
    });
    win.on('closed', () => {
      if (this.window === win) {
        const wasActive = this.active;
        this.window = null;
        this.pinned = false;
        this.clearHover();
        this.openAnchor = undefined;
        this.active = false;
        if (wasActive) this.panel.handle({ type: 'panel', open: false });
      }
    });
    win.webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') {
        event.preventDefault();
        this.controller.hideWithOwner();
      }
    });
    return win;
  }

  private position(win: BrowserWindow): void {
    const current = win.getBounds();
    const anchor = this.pinned ? current : this.openAnchor ??
      (this.anchor?.width && this.anchor.height
        ? this.anchor
        : { ...screen.getCursorScreenPoint(), width: 0, height: 0 });
    const area = screen.getDisplayNearestPoint({ x: anchor.x + anchor.width / 2, y: anchor.y + anchor.height / 2 }).workArea;
    const zoom = win.webContents.getZoomFactor();
    const width = Math.min(Math.ceil(quotaPanelWidth(widestQuotaPanelTubes(this.panel.view)) * zoom), area.width);
    const height = Math.min(Math.ceil(this.contentHeight * zoom), Math.floor(area.height * QUOTA_PANEL_DESIGN.metrics.heightShare));
    const next = this.pinned ? {
      x: Math.max(area.x, Math.min(current.x, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(current.y, area.y + area.height - height)),
      width, height,
    } : placeTrayCard({ anchor, area, width, height });
    if (current.x !== next.x || current.y !== next.y || current.width !== width || current.height !== height) {
      win.setBounds(next);
    }
  }
}
