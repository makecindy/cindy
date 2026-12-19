import type { BrowserWindow, WebContents } from 'electron';
import type { SupportedLocale } from '../../shared/locale.js';
import {
  RESOURCE_USAGE_WINDOW_LOCALE_CHANGED_CHANNEL,
  RESOURCE_USAGE_WINDOW_SAMPLING_ACTIVE_CHANNEL,
} from '../../shared/resourceUsageWindow.js';

import { t } from '../i18n.desktop.js';
import { createLogger } from '../logger.js';

const log = createLogger('resource-usage-window-controller');
// 认定「这个窗口起不来」的时限：到点仍没挂载就销毁重建。
const DEFAULT_OPEN_TIMEOUT_MS = 5000;
// 只提前「显示」的时限：壳已经挂上、首份采样还没到，就先露加载态。
// 与上面分开，慢启动的窗口不会被提前销毁。
const DEFAULT_SHOW_TIMEOUT_MS = 1500;
const DEFAULT_PREWARM_TIMEOUT_MS = 10_000;
const DEFAULT_RECOVERY_STABILITY_MS = 30_000;
const DEFAULT_LEAVE_TIMEOUT_MS = 2000;
const MAX_AUTOMATIC_RECOVERY_ATTEMPTS = 1;

export interface ResourceUsageOwnerWindow {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  isVisible?(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  on?(event: 'hide' | 'minimize' | 'closed', listener: () => void): unknown;
}

export interface ResourceUsageWindowControllerDeps {
  createWindow: () => BrowserWindow;
  activityChannel?: string | null;
  activityPayload?: (active: boolean) => unknown;
  localeChannel?: string;
  prewarmWork?: boolean;
  requirePresentationReady?: boolean;
  keepPendingOpenOnNativeHide?: boolean;
  pauseWhenHidden?: boolean;
  onActivityChanged?: (window: BrowserWindow, active: boolean) => void;
  onOpenWindowInvalidated?: (window: BrowserWindow) => void;
  onBeforeShow?: (window: BrowserWindow) => void;
  showWindow?: (win: BrowserWindow) => void;
  transferWindow?: (win: BrowserWindow, trigger: 'presentation-ready' | 'timeout') => void;
  recoverHiddenWindow?: () => void;
  hideWindow?: (win: BrowserWindow) => void;
  onCloseRequested?: (window: BrowserWindow) => void;
  onUnavailable?: () => void;
  isOpenSender: (sender: WebContents) => boolean;
  getOwnerWindow?: (sender: WebContents) => ResourceUsageOwnerWindow | null;
  platform?: NodeJS.Platform;
  resolveNativeTitle?: (locale: SupportedLocale | null) => string;
  openTimeoutMs?: number;
  /** 壳已挂载、首份采样未到时的提前显示时限；与 openTimeoutMs（认定启动失败）分开。 */
  showTimeoutMs?: number;
  prewarmTimeoutMs?: number;
  recoveryStabilityMs?: number;
  leaveTimeoutMs?: number;
}

export class ResourceUsageWindowController {
  private winRef: BrowserWindow | null = null;
  private rendererReady = false;
  private presentationReady = false;
  private showTimeout: ReturnType<typeof setTimeout> | null = null;
  private visible = false;
  private pendingOpen = false;
  private openTimeout: NodeJS.Timeout | null = null;
  private prewarmTimeout: NodeJS.Timeout | null = null;
  private prewarmAwaitingRenderer = false;
  private recoveryStabilityTimeout: NodeJS.Timeout | null = null;
  private leaveTimeout: NodeJS.Timeout | null = null;
  private samplingActive = false;
  private automaticRecoveryAttempts = 0;
  private destroyingWindow = false;
  private disposed = false;
  private locale: SupportedLocale | null = null;
  private lastOwner: ResourceUsageOwnerWindow | null = null;
  private ownerHideUnsubscribers: Array<() => void> = [];
  private enteringNativeFullscreen = false;
  private visibilityGeneration = 0;

  constructor(private readonly deps: ResourceUsageWindowControllerDeps) {}

  prewarm(): void {
    if (this.disposed) return;
    this.ensureWindow();
  }

  getPresentationReadyWindow(): BrowserWindow | null {
    return this.presentationReady && this.winRef && !this.winRef.isDestroyed()
      ? this.winRef
      : null;
  }

  resetPresentation(): void {
    this.presentationReady = false;
  }

  rendererFailed(sender: WebContents): void {
    const win = this.windowForSender(sender);
    if (win) this.invalidateWindow(win, 'renderer reported a rendering failure');
  }

  open(sender: WebContents): boolean {
    if (this.disposed) return false;
    if (!this.deps.isOpenSender(sender)) {
      log.warn('resource-usage open from non-main window ignored');
      return false;
    }
    this.resetRecoveryBudget();
    this.clearRecoveryStabilityTimeout();
    this.prewarmAwaitingRenderer = false;
    this.clearPrewarmTimeout();
    this.pendingOpen = true;
    this.rememberOwner(sender);
    const win = this.ensureWindow();
    if (!win) {
      this.pendingOpen = false;
      return false;
    }
    this.setSamplingActive(win, true);

    if (this.visible || win.isVisible()) {
      this.showAndFocus(win);
      return true;
    }
    if (this.presentationReady) {
      this.showAndFocus(win);
      return true;
    }
    // 注意顺序：scheduleOpenFallback 会清掉所有兜底计时器，提前显示要排在它后面。
    this.scheduleOpenFallback(win);
    this.scheduleShowFallback(win);
    return true;
  }

  /**
   * 壳已挂载、首份采样还没到：先把窗口露出来（面板自带加载态），别让用户干等。
   * 壳还没挂上就什么都不做 —— 那是启动失败，交给 scheduleOpenFallback 判定。
   */
  private scheduleShowFallback(win: BrowserWindow): void {
    this.clearShowTimeout();
    this.showTimeout = setTimeout(() => {
      this.showTimeout = null;
      if (win !== this.winRef || win.isDestroyed() || !this.pendingOpen) return;
      if (!this.rendererReady) return;
      this.showAndFocus(win);
      log.info('resource-usage shown with loading state before first sample');
    }, this.deps.showTimeoutMs ?? DEFAULT_SHOW_TIMEOUT_MS);
    this.showTimeout.unref?.();
  }

  /** renderer 根组件已挂载；用于确认超时兜底至少有 React 壳可展示。 */
  markRendererReady(sender: WebContents): boolean {
    const win = this.windowForSender(sender);
    if (!win) return false;
    this.rendererReady = true;
    if (this.prewarmAwaitingRenderer) {
      this.prewarmAwaitingRenderer = false;
      this.samplingActive = this.deps.prewarmWork ?? this.platform() !== 'win32';
      if (this.samplingActive) this.schedulePrewarmFallback(win);
    }
    if (this.locale) this.sendLocale(win, this.locale);
    this.setSamplingActive(win, this.samplingActive);
    if (!this.samplingActive && !this.visible && !this.pendingOpen) this.clearPrewarmTimeout();
    return true;
  }

  markPresentationReady(sender: WebContents): boolean {
    const win = this.windowForSender(sender);
    if (!win) return false;
    this.presentationReady = true;
    this.prewarmAwaitingRenderer = false;
    this.scheduleRecoveryStabilityReset(win);
    this.clearPrewarmTimeout();
    if (this.pendingOpen) {
      this.showAndFocus(win);
      return true;
    }
    if (!this.visible && !this.pendingOpen && this.deps.pauseWhenHidden !== false)
      this.setSamplingActive(win, false);
    return true;
  }

  close(sender: WebContents): boolean {
    const win = this.windowForSender(sender);
    if (!win) return false;
    this.hideWindow(win);
    return true;
  }

  hideWithOwner(): boolean {
    const win = this.winRef;
    if (!win || win.isDestroyed()) return false;
    this.hideWindow(win, { restoreOwner: false });
    return true;
  }

  setLocale(locale: SupportedLocale): void {
    this.locale = locale;
    const win = this.winRef;
    if (!win || win.isDestroyed()) return;
    this.applyNativeTitle(win);
    this.sendLocale(win, locale);
  }

  private applyNativeTitle(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    win.setTitle(this.nativeTitle());
  }

  private nativeTitle(): string {
    return this.deps.resolveNativeTitle?.(this.locale) ?? t('titleBar.menuItems.resourceUsage');
  }

  private sendLocale(win: BrowserWindow, locale: SupportedLocale): void {
    if (win.webContents.isDestroyed()) return;
    try {
      win.webContents.send(this.deps.localeChannel ?? RESOURCE_USAGE_WINDOW_LOCALE_CHANGED_CHANNEL, locale);
    } catch {
    }
  }

  destroyWindow(): void {
    this.clearOpenTimeout();
    this.clearPrewarmTimeout();
    this.pendingOpen = false;
    const win = this.winRef;
    if (!win || win.isDestroyed()) {
      this.resetWindowState();
      return;
    }
    this.destroyCachedWindow(win);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.destroyWindow();
  }

  isOpen(): boolean {
    return this.winRef !== null && !this.winRef.isDestroyed();
  }

  allowsProcessMonitorSampling(sender: WebContents): boolean {
    const win = this.winRef;
    if (!win || win.isDestroyed() || sender !== win.webContents) return true;
    return this.samplingActive;
  }

  resetRecoveryBudget(): void {
    this.automaticRecoveryAttempts = 0;
  }

  private ensureWindow(): BrowserWindow | null {
    if (this.winRef && !this.winRef.isDestroyed()) return this.winRef;
    let win: BrowserWindow;
    try {
      win = this.deps.createWindow();
    } catch (error) {
      this.resetWindowState();
      this.deps.onUnavailable?.();
      log.error('resource-usage window creation failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    this.winRef = win;
    this.rendererReady = false;
    this.presentationReady = false;
    this.visible = false;
    this.prewarmAwaitingRenderer = !this.pendingOpen;
    this.samplingActive = this.pendingOpen || (this.deps.prewarmWork ?? this.platform() !== 'win32');
    this.destroyingWindow = false;
    if (!this.deps.transferWindow) this.applyNativeTitle(win);
    if (this.locale) this.sendLocale(win, this.locale);
    win.on('close', (event) => {
      if (win !== this.winRef || this.destroyingWindow || this.disposed) return;
      event.preventDefault();
      if (this.deps.onCloseRequested) this.deps.onCloseRequested(win);
      else this.hideWindow(win);
    });
    win.on('closed', () => this.onClosed(win));
    win.on('show', () => this.onNativeVisibilityChanged(win, true));
    win.on('restore', () => this.onNativeVisibilityChanged(win, true));
    win.on('hide', () => this.onNativeVisibilityChanged(win, false));
    win.on('minimize', () => this.onNativeVisibilityChanged(win, false));
    win.on('enter-full-screen', () => {
      if (win === this.winRef && !win.isDestroyed()) this.enteringNativeFullscreen = false;
    });
    win.on('leave-full-screen', () => {
      if (win === this.winRef && !win.isDestroyed()) this.enteringNativeFullscreen = false;
    });
    win.webContents.on('page-title-updated', (event) => {
      if (win !== this.winRef || this.deps.transferWindow) return;
      event.preventDefault();
      this.applyNativeTitle(win);
    });
    win.webContents.on('did-start-loading', () => this.onRendererReloadStarted(win));
    win.webContents.on(
      'did-fail-load',
      (_event, errorCode, errorDescription, _validatedUrl, isMainFrame) => {
        if (isMainFrame && errorCode !== -3) {
          this.invalidateWindow(win, `load failed (${errorCode}): ${errorDescription}`);
        }
      },
    );
    win.webContents.on('render-process-gone', (_event, details) => {
      this.invalidateWindow(win, `renderer process gone: ${details.reason}`);
    });
    this.schedulePrewarmFallback(win);
    return win;
  }

  private windowForSender(sender: WebContents): BrowserWindow | null {
    const win = this.winRef;
    if (!win || win.isDestroyed() || sender !== win.webContents) {
      log.warn('resource-usage window signal from non-resource window ignored');
      return null;
    }
    return win;
  }

  private scheduleOpenFallback(win: BrowserWindow): void {
    this.clearOpenTimeout();
    this.openTimeout = setTimeout(() => {
      this.openTimeout = null;
      if (win !== this.winRef || win.isDestroyed() || !this.pendingOpen) return;
      if (!this.rendererReady || (this.deps.requirePresentationReady && !this.presentationReady)) {
        this.invalidateWindow(win, 'renderer readiness timed out');
        return;
      }
      if (!this.presentationReady) {
        this.showAndFocus(win, 'timeout');
        log.warn('resource-usage presentation timed out; showing fallback state');
      }
    }, this.deps.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS);
    this.openTimeout.unref?.();
  }

  private showAndFocus(
    win: BrowserWindow,
    trigger: 'presentation-ready' | 'timeout' = 'presentation-ready',
  ): void {
    if (this.deps.transferWindow) {
      this.resetWindowState();
      this.deps.transferWindow(win, trigger);
      return;
    }
    this.prewarmAwaitingRenderer = false;
    this.clearOpenTimeout();
    this.clearPrewarmTimeout();
    this.clearLeaveTimeout();
    this.pendingOpen = false;
    if (!win.isVisible()) this.enteringNativeFullscreen = false;
    this.visibilityGeneration += 1;
    this.setSamplingActive(win, true);
    if (!this.deps.transferWindow) this.applyNativeTitle(win);
    this.deps.onBeforeShow?.(win);
    if (win.isMinimized()) win.restore();
    if (this.deps.showWindow) this.deps.showWindow(win);
    else {
      win.show();
      win.moveTop?.();
      win.focus();
    }
    this.visible = true;
  }

  private hideWindow(win: BrowserWindow, options: { restoreOwner?: boolean } = {}): void {
    this.prewarmAwaitingRenderer = false;
    this.clearOpenTimeout();
    this.clearPrewarmTimeout();
    this.clearLeaveTimeout();
    this.pendingOpen = false;
    this.setSamplingActive(win, false);
    if (win.isDestroyed()) return;
    const generation = ++this.visibilityGeneration;
    const finishHide = (): void => {
      if (generation !== this.visibilityGeneration || win !== this.winRef || win.isDestroyed()) {
        return;
      }
      this.visibilityGeneration += 1;
      this.clearLeaveTimeout();
      this.hideNativeWindow(win);
      this.visible = false;
      if (options.restoreOwner !== false) this.focusOwnerWindow();
    };
    if (this.platform() === 'darwin' && (this.enteringNativeFullscreen || win.isFullScreen())) {
      win.once('leave-full-screen', finishHide);
      win.setFullScreen(false);
      this.leaveTimeout = setTimeout(
        finishHide,
        this.deps.leaveTimeoutMs ?? DEFAULT_LEAVE_TIMEOUT_MS,
      );
      this.leaveTimeout.unref?.();
      return;
    }
    finishHide();
  }

  private rememberOwner(sender: WebContents): void {
    const owner = this.deps.getOwnerWindow?.(sender) ?? null;
    this.unbindOwnerVisibility();
    this.lastOwner = owner && !owner.isDestroyed() ? owner : null;
    this.bindOwnerVisibility(this.lastOwner);
  }

  private bindOwnerVisibility(owner: ResourceUsageOwnerWindow | null): void {
    if (!owner?.on) return;
    const hide = () => this.hideWithOwner();
    if (this.platform() === 'darwin') {
      const trackFullscreenEntry = () => this.trackFullscreenEntryFromOwnerHide();
      owner.on('hide', trackFullscreenEntry);
      owner.on('minimize', hide);
      owner.on('closed', hide);
      this.ownerHideUnsubscribers = [
        () => this.safeOff(owner, 'hide', trackFullscreenEntry),
        () => this.safeOff(owner, 'minimize', hide),
        () => this.safeOff(owner, 'closed', hide),
      ];
      return;
    }
    const events: Array<'hide' | 'minimize' | 'closed'> = ['hide', 'minimize', 'closed'];
    for (const event of events) owner.on(event, hide);
    this.ownerHideUnsubscribers = events.map((event) => () => this.safeOff(owner, event, hide));
  }

  private trackFullscreenEntryFromOwnerHide(): void {
    const win = this.winRef;
    if (!win || win.isDestroyed() || !win.isVisible() || win.isFullScreen()) return;
    this.enteringNativeFullscreen = true;
  }

  private unbindOwnerVisibility(): void {
    for (const unsubscribe of this.ownerHideUnsubscribers) unsubscribe();
    this.ownerHideUnsubscribers = [];
  }

  private safeOff(
    owner: ResourceUsageOwnerWindow,
    event: 'hide' | 'minimize' | 'closed',
    listener: () => void,
  ): void {
    const removable = owner as ResourceUsageOwnerWindow & {
      off?(event: 'hide' | 'minimize' | 'closed', listener: () => void): unknown;
      removeListener?(event: 'hide' | 'minimize' | 'closed', listener: () => void): unknown;
    };
    removable.off?.(event, listener);
    removable.removeListener?.(event, listener);
  }

  private ownerWindow(): ResourceUsageOwnerWindow | null {
    const owner = this.lastOwner;
    if (!owner || owner.isDestroyed()) {
      this.lastOwner = null;
      return null;
    }
    return owner;
  }

  private platform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform;
  }

  private focusOwnerWindow(): void {
    const owner = this.ownerWindow();
    if (!owner) return;
    if (owner.isMinimized()) return;
    if (owner.isVisible && !owner.isVisible()) return;
    owner.show();
    owner.focus();
  }

  private setSamplingActive(win: BrowserWindow, active: boolean): void {
    this.samplingActive = active;
    this.deps.onActivityChanged?.(win, active);
    if (this.deps.activityChannel === null || win.isDestroyed() || win.webContents.isDestroyed()) return;
    try {
      win.webContents.send(this.deps.activityChannel ?? RESOURCE_USAGE_WINDOW_SAMPLING_ACTIVE_CHANNEL, this.deps.activityPayload?.(active) ?? active);
    } catch {
    }
  }

  private onClosed(win: BrowserWindow): void {
    if (win !== this.winRef) return;
    this.resetWindowState();
  }

  private onNativeVisibilityChanged(win: BrowserWindow, visible: boolean): void {
    if (win !== this.winRef || win.isDestroyed()) return;
    if (!visible && this.pendingOpen && this.deps.keepPendingOpenOnNativeHide) return;
    this.prewarmAwaitingRenderer = false;
    this.clearPrewarmTimeout();
    this.visible = visible;
    if (this.deps.pauseWhenHidden !== false) this.setSamplingActive(win, visible);
    if (!visible && this.pendingOpen) {
      this.pendingOpen = false;
      this.clearOpenTimeout();
    }
  }

  private resetWindowState(options: { preserveOwner?: boolean } = {}): void {
    this.clearOpenTimeout();
    this.clearPrewarmTimeout();
    this.clearRecoveryStabilityTimeout();
    this.clearLeaveTimeout();
    this.winRef = null;
    this.rendererReady = false;
    this.prewarmAwaitingRenderer = false;
    this.presentationReady = false;
    this.visible = false;
    this.pendingOpen = false;
    this.samplingActive = false;
    this.destroyingWindow = false;
    this.enteringNativeFullscreen = false;
    if (!options.preserveOwner) {
      this.unbindOwnerVisibility();
      this.lastOwner = null;
    }
  }

  private clearShowTimeout(): void {
    if (!this.showTimeout) return;
    clearTimeout(this.showTimeout);
    this.showTimeout = null;
  }

  private clearOpenTimeout(): void {
    this.clearShowTimeout();
    if (!this.openTimeout) return;
    clearTimeout(this.openTimeout);
    this.openTimeout = null;
  }

  private schedulePrewarmFallback(win: BrowserWindow): void {
    this.clearPrewarmTimeout();
    if (this.visible || this.pendingOpen) return;
    this.prewarmTimeout = setTimeout(() => {
      this.prewarmTimeout = null;
      if (win !== this.winRef || win.isDestroyed() || this.visible || this.pendingOpen) return;
      this.setSamplingActive(win, false);
      log.warn('auxiliary window prewarm timed out; background work paused', {
        webContentsId: win.webContents.id,
        activityChannel: this.deps.activityChannel ?? RESOURCE_USAGE_WINDOW_SAMPLING_ACTIVE_CHANNEL,
        phase: this.rendererReady ? 'presentation' : 'renderer',
      });
    }, this.deps.prewarmTimeoutMs ?? DEFAULT_PREWARM_TIMEOUT_MS);
    this.prewarmTimeout.unref?.();
  }

  private clearPrewarmTimeout(): void {
    if (!this.prewarmTimeout) return;
    clearTimeout(this.prewarmTimeout);
    this.prewarmTimeout = null;
  }

  private clearLeaveTimeout(): void {
    if (!this.leaveTimeout) return;
    clearTimeout(this.leaveTimeout);
    this.leaveTimeout = null;
  }

  private scheduleRecoveryStabilityReset(win: BrowserWindow): void {
    this.clearRecoveryStabilityTimeout();
    if (this.automaticRecoveryAttempts === 0) return;
    this.recoveryStabilityTimeout = setTimeout(() => {
      this.recoveryStabilityTimeout = null;
      if (win !== this.winRef || win.isDestroyed() || !this.presentationReady) return;
      this.automaticRecoveryAttempts = 0;
    }, this.deps.recoveryStabilityMs ?? DEFAULT_RECOVERY_STABILITY_MS);
    this.recoveryStabilityTimeout.unref?.();
  }

  private clearRecoveryStabilityTimeout(): void {
    if (!this.recoveryStabilityTimeout) return;
    clearTimeout(this.recoveryStabilityTimeout);
    this.recoveryStabilityTimeout = null;
  }

  private hideNativeWindow(win: BrowserWindow): void {
    if (this.deps.hideWindow) this.deps.hideWindow(win);
    else win.hide();
  }

  private onRendererReloadStarted(win: BrowserWindow): void {
    if (win !== this.winRef || win.isDestroyed()) return;
    const shouldRestore = this.visible || this.pendingOpen;
    if (this.visible) this.hideNativeWindow(win);
    this.rendererReady = false;
    this.presentationReady = false;
    this.prewarmAwaitingRenderer = !shouldRestore;
    this.setSamplingActive(win, shouldRestore || (this.deps.prewarmWork ?? this.platform() !== 'win32'));
    if (shouldRestore) {
      this.pendingOpen = true;
      this.scheduleOpenFallback(win);
      return;
    }
    this.schedulePrewarmFallback(win);
  }

  private invalidateWindow(win: BrowserWindow, reason: string): void {
    if (win !== this.winRef || win.isDestroyed()) return;
    const reopen = !this.deps.transferWindow && (this.pendingOpen || this.visible);
    const owner = this.lastOwner;
    log.warn('resource-usage cached window invalidated', { reason, reopen });
    if (reopen) this.deps.onOpenWindowInvalidated?.(win);
    this.destroyCachedWindow(win, { preserveOwner: reopen });
    if (this.disposed || (!reopen && !this.deps.recoverHiddenWindow)) return;
    if (this.automaticRecoveryAttempts >= MAX_AUTOMATIC_RECOVERY_ATTEMPTS) {
      log.error('resource-usage automatic recovery exhausted', { reason });
      this.deps.onUnavailable?.();
      return;
    }
    this.automaticRecoveryAttempts += 1;
    if (!reopen) {
      this.deps.recoverHiddenWindow?.();
      return;
    }
    this.pendingOpen = true;
    this.unbindOwnerVisibility();
    this.lastOwner = owner && !owner.isDestroyed() ? owner : null;
    this.bindOwnerVisibility(this.lastOwner);
    const replacement = this.ensureWindow();
    if (!replacement) {
      this.pendingOpen = false;
      return;
    }
    this.setSamplingActive(replacement, true);
    this.scheduleOpenFallback(replacement);
  }

  private destroyCachedWindow(win: BrowserWindow, options: { preserveOwner?: boolean } = {}): void {
    if (win !== this.winRef) return;
    this.setSamplingActive(win, false);
    this.resetWindowState({ preserveOwner: options.preserveOwner });
    this.destroyingWindow = true;
    try {
      if (!win.isDestroyed()) win.destroy();
    } finally {
      this.destroyingWindow = false;
    }
  }
}
