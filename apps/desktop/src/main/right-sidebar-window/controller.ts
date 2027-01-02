import type { BrowserWindow, WebContents } from 'electron';

import type {
  RsbWindowCommand,
  RsbWindowCommandRouteRequest,
  RsbWindowCommandRouteResult,
  RsbWindowContext,
  RsbWindowState,
  RsbWindowTabHandoff,
} from '../../shared/rightSidebarWindow.js';
import {
  RSB_WINDOW_STATE_CHANGED_CHANNEL,
  RSB_WINDOW_LOCALE_CHANGED_CHANNEL,
  RSB_WINDOW_PRESENTATION_READY_CHANNEL,
  RSB_WINDOW_RENDERER_READY_CHANNEL,
  RSB_WINDOW_VISIBILITY_CHANGED_CHANNEL,
} from '../../shared/rightSidebarWindow.js';
import type { SupportedLocale } from '../../shared/locale.js';
import type { RsbWindowSettings } from './settings-store.js';

import { sendToLiveWindow } from '../sendToLiveWindow.js';
import { broadcastWindowHiddenState } from '../windowHiddenBroadcast.js';

export function broadcastRsbWindowState(windows: BrowserWindow[], state: Parameters<RsbWindowControllerDeps['broadcastState']>[0]): void {
  for (const win of windows) {
    try {
      sendToLiveWindow(win, RSB_WINDOW_STATE_CHANGED_CHANNEL, state);
    } catch {
    }
  }
}

interface ControllerLogger {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export interface RsbWindowControllerDeps {
  settings: {
    read(): RsbWindowSettings;
    writePatch(patch: Partial<RsbWindowSettings>): void;
  };
  createWindow: () => BrowserWindow;
  getMainWindow: () => BrowserWindow | null;
  broadcastState: (state: {
    detached: boolean;
    open: boolean;
    hostSessionId?: string;
    userClose?: boolean;
  }) => void;
  sendToWindow: (win: BrowserWindow, channel: string, payload: unknown) => void;
  resolveHostContext?: (
    sessionId: string,
  ) => RsbWindowContext | null | Promise<RsbWindowContext | null>;
  onWindowWillShow?: (win: BrowserWindow) => void;
  onWindowHidden?: (win: BrowserWindow) => void;
  contextChannel: string;
  commandChannel: string;
  tabHandoffChannel?: string;
  isQuitting: () => boolean;
  canCloseWindow?: () => boolean;
  log: ControllerLogger;
}

const READY_TIMEOUT_MS = 8000;
const DEFAULT_OPEN_TIMEOUT_MS = 5000;
const LEAVE_FULLSCREEN_TIMEOUT_MS = 2_000;
const DEFAULT_PREWARM_TIMEOUT_MS = 10_000;
const DEFAULT_RECOVERY_STABILITY_MS = 30_000;
const MAX_AUTOMATIC_RECOVERY_ATTEMPTS = 1;
const MAX_DEFERRED_SESSIONS = 8;
const MAX_KNOWN_CONTEXTS = 32;
const MAX_ADOPT_RESOLVE_RETRIES = 5;
const ADOPT_RESOLVE_RETRY_MS = 400;
const ADOPT_RESOLVE_SLOW_RETRY_MS = 2_000;
const MAX_DEFERRED_COMMANDS_PER_SESSION = 32;

function commandHostSessionId(cmd: RsbWindowCommand): string {
  if (cmd.type === 'open-plugin-view') return '';
  return cmd.type === 'open-turn-review' ? (cmd.hostSessionId ?? cmd.sessionId) : cmd.sessionId;
}

function segmentAfterLastOrcaClose(queue: readonly RsbWindowCommand[]): readonly RsbWindowCommand[] {
  for (let i = queue.length - 1; i >= 0; i -= 1) {
    if (queue[i].type === 'close-orca-workers-tab') return queue.slice(i + 1);
  }
  return queue;
}

export class RsbWindowController {
  private winRef: BrowserWindow | null = null;
  private destroyingWindow = false;
  private rendererReady = false;
  private presentationReady = false;
  private visible = false;
  private pendingOpen = false;
  private pendingOpenShouldFocus = true;
  private openFallbackExtended = false;
  private disposed = false;
  private readyWaiters: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
    timeout: NodeJS.Timeout;
    sessionId?: string;
  }> = [];
  private hostWaiters: Array<{
    sessionId: string;
    resolve: () => void;
    reject: (err: Error) => void;
    timeout: NodeJS.Timeout;
  }> = [];
  private pendingFullscreenHide: { timer: NodeJS.Timeout; finish: () => void } | null = null;
  private openTimeout: NodeJS.Timeout | null = null;
  private prewarmTimeout: NodeJS.Timeout | null = null;
  private recoveryStabilityTimeout: NodeJS.Timeout | null = null;
  private automaticRecoveryAttempts = 0;
  private lastContext: RsbWindowContext | null = null;
  private lastReportedContext: RsbWindowContext | null = null;
  private pinnedSessionId: string | null = null;
  private lastHostSessionId: string | null = null;
  private adoptRetryTimer: NodeJS.Timeout | null = null;
  private adoptRetryAttempts = 0;
  private knownContexts = new Map<string, RsbWindowContext>();
  private pendingDetachedTabHandoff: RsbWindowTabHandoff | null = null;
  private deferredCommands = new Map<string, RsbWindowCommand[]>();
  private returning = false;
  private locale: SupportedLocale | null = null;

  constructor(private readonly deps: RsbWindowControllerDeps) {}

  getState(): RsbWindowState {
    const s = this.deps.settings.read();
    return {
      detached: s.detached,
      lastOpen: s.lastOpen,
      open: this.isOpen() || this.pendingOpen,
      ...(this.lastHostSessionId ? { hostSessionId: this.lastHostSessionId } : {}),
    };
  }

  prewarm(): void {
    if (this.disposed) return;
    this.ensureWindow();
  }

  setLocale(locale: SupportedLocale): void {
    this.locale = locale;
    if (!this.winRef || this.winRef.isDestroyed()) return;
    try {
      this.winRef.webContents.send(RSB_WINDOW_LOCALE_CHANGED_CHANNEL, locale);
    } catch {
    }
  }

  open(opts: { userInitiated?: boolean; sessionId?: string } = {}): void {
    if (this.disposed) return;
    if (this.pendingFullscreenHide && opts.userInitiated === false) return;
    this.clearFullscreenHide();
    const userInitiated = opts.userInitiated !== false;
    const revealSessionId = typeof opts.sessionId === 'string' ? opts.sessionId.trim() : '';
    if (userInitiated) {
      const currentHost = this.lastContext?.available ? this.lastContext.sessionId : '';
      const targetHost = revealSessionId || currentHost;
      if (this.pinnedSessionId && targetHost && this.pinnedSessionId !== targetHost) {
        this.replacePinnedSession(null);
      }
    }
    if (
      revealSessionId &&
      (userInitiated === false || this.lastContext?.sessionId !== revealSessionId)
    ) {
      void this.waitForHostSession(revealSessionId).catch(() => {
      });
    }

    this.automaticRecoveryAttempts = 0;
    this.clearRecoveryStabilityTimeout();
    this.deps.settings.writePatch({ lastOpen: true });

    if (this.winRef && !this.winRef.isDestroyed()) {
      if (this.rendererReady && this.visible && this.winRef.isVisible()) {
        if (userInitiated) {
          this.pendingOpenShouldFocus = true;
          this.winRef.focus();
        }
        return;
      }
      if (this.presentationReady) {
        this.showWindow(this.winRef, userInitiated);
        return;
      }
      this.winRef.webContents.setBackgroundThrottling(false);
      this.pendingOpenShouldFocus = this.pendingOpen
        ? this.pendingOpenShouldFocus || userInitiated
        : userInitiated;
      this.pendingOpen = true;
      this.scheduleOpenFallback(this.winRef);
      this.broadcast();
      return;
    }

    this.pendingOpen = true;
    this.pendingOpenShouldFocus = userInitiated;
    const win = this.ensureWindow();
    if (!win) {
      this.pendingOpen = false;
      this.pendingOpenShouldFocus = true;
      return;
    }
    if (this.presentationReady) {
      this.showWindow(win, userInitiated);
      return;
    }
    this.scheduleOpenFallback(win);
    this.broadcast();
  }

  close(opts: { userClose?: boolean } = {}): void {
    if (this.winRef && !this.winRef.isDestroyed()) {
      this.hideWindow(this.winRef, opts);
    } else {
      this.deps.settings.writePatch({ lastOpen: false });
      this.pendingOpen = false;
      this.pendingOpenShouldFocus = true;
      this.broadcast(opts);
    }
  }

  getHandoffWindowForSession(sessionId: string): BrowserWindow | null {
    if (this.disposed || !this.rendererReady || !(this.isOpen() || this.pendingOpen)) return null;
    const activeSessionId = this.lastContext?.available ? this.lastContext.sessionId : null;
    return activeSessionId === sessionId ? this.winRef : null;
  }

  closeIfOpenForSession(sessionId: string): boolean {
    if (!this.getHandoffWindowForSession(sessionId)) return false;
    this.close({ userClose: false });
    return true;
  }

  setDetached(next: boolean, handoff?: RsbWindowTabHandoff): RsbWindowState {
    this.deps.settings.writePatch({ detached: next });
    if (next) {
      this.queueTabHandoffToDetachedHost(handoff);
      this.open({ userInitiated: true });
    } else {
      this.pendingDetachedTabHandoff = null;
      this.sendTabHandoffToAttachedHost(handoff);
      this.disposeCachedWindow();
      this.flushDeferredCommandsToAttachedHost();
    }
    return this.getState();
  }

  setReturning(returning: boolean): RsbWindowState {
    this.returning = returning;
    if (!returning) this.flushDeferredCommandsToDetachedHost();
    return this.getState();
  }

  markRendererReady(sender: WebContents): boolean {
    const win = this.winRef;
    if (!win || win.isDestroyed() || sender !== win.webContents) return false;
    this.rendererReady = true;
    if (this.locale) {
      try {
        sender.send(RSB_WINDOW_LOCALE_CHANGED_CHANNEL, this.locale);
      } catch {
      }
    }
    return true;
  }

  markPresentationReady(sender: WebContents): boolean {
    const win = this.winRef;
    if (!win || win.isDestroyed() || sender !== win.webContents) return false;
    this.presentationReady = true;
    sender.setBackgroundThrottling(true);
    this.scheduleRecoveryStabilityReset();
    this.clearPrewarmTimeout();
    const waiters = this.readyWaiters.splice(0);
    for (const w of waiters) {
      clearTimeout(w.timeout);
      w.resolve();
    }
    this.flushTabHandoffToDetachedHost();
    if (this.pendingOpen) {
      this.showWindow(win, this.pendingOpenShouldFocus);
    }
    this.flushDeferredCommandsToDetachedHost();
    if (this.pinnedSessionId && this.lastContext?.sessionId !== this.pinnedSessionId) {
      this.pokeAdoptRetry(this.pinnedSessionId);
    }
    return true;
  }

  refreshContext(sender: WebContents): void {
    const win = this.winRef;
    if (!win || win.isDestroyed() || sender !== win.webContents) return;
    if (!this.visible) return;
    if (!this.lastContext) return;
    this.deps.sendToWindow(win, this.deps.contextChannel, this.lastContext);
  }

  destroyWindow(): void {
    this.clearOpenTimeout();
    this.clearPrewarmTimeout();
    this.pendingOpen = false;
    if (!this.winRef || this.winRef.isDestroyed()) {
      this.resetWindowState();
      return;
    }
    this.destroyCachedWindow();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.knownContexts.clear();
    this.destroyWindow();
  }

  async ensureOpenForAutomation(opts: { userInitiated?: boolean; sessionId?: string } = {}): Promise<void> {
    if (!this.deps.settings.read().detached) return;
    this.open({
      userInitiated: opts.userInitiated === true,
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    });
    if (!this.presentationReady) {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          const idx = this.readyWaiters.findIndex((w) => w.timeout === timeout);
          if (idx >= 0) this.readyWaiters.splice(idx, 1);
          reject(new Error(`right-sidebar window ready timeout after ${READY_TIMEOUT_MS}ms`));
          if (opts.sessionId) this.releaseUnresolvedHostPin(opts.sessionId);
        }, READY_TIMEOUT_MS);
        this.readyWaiters.push({ resolve, reject, timeout, sessionId: opts.sessionId });
      });
    }
    if (opts.sessionId) await this.waitForHostSession(opts.sessionId);
  }

  setContext(ctx: RsbWindowContext): void {
    this.rememberContext(ctx);
    this.lastReportedContext = ctx;
    if (this.pinnedSessionId) {
      if (ctx.available && ctx.sessionId === this.pinnedSessionId) {
        this.clearPinnedSession();
      } else if (ctx.available && ctx.sessionId) {
        this.pokeAdoptRetry(this.pinnedSessionId);
        return;
      } else {
        const pinned = this.pinnedSessionId;
        this.clearPinnedSession();
        if (pinned) this.settleHostWaiters(pinned, false);
      }
    }
    if (!ctx.available) this.cancelPendingOpen();
    this.lastContext = ctx;
    this.rememberLastHostSession(ctx, { onlyIfShowing: true });
    this.revealPendingOpenIfHostReady();
    if (this.visible && this.winRef && !this.winRef.isDestroyed()) {
      this.deps.sendToWindow(this.winRef, this.deps.contextChannel, ctx);
    }
    this.flushDeferredCommandsToDetachedHost();
    if (ctx.available && ctx.sessionId) {
      this.settleHostWaiters(ctx.sessionId, true);
      if (!this.deps.settings.read().detached) {
        this.flushDeferredCommandsToAttachedHost(ctx.sessionId);
      }
    }
  }

  getContext(): RsbWindowContext | null {
    return this.visible ? this.lastContext : null;
  }

  async routeCommand(
    request: RsbWindowCommandRouteRequest,
  ): Promise<RsbWindowCommandRouteResult> {
    const command: RsbWindowCommand = request.command.type === 'open-plugin-task'
      ? { ...request.command, userInitiated: request.userInitiated === true }
      : request.command;
    const userInitiated = request.userInitiated !== false;
    const closingAtRequest = this.pendingFullscreenHide;
    const allowOpen = request.allowOpen && (userInitiated || !closingAtRequest);
    if (!this.deps.settings.read().detached) return 'attached';
    if (command.type === 'open-plugin-view') {
      if (allowOpen) await this.ensureOpenForAutomation({ userInitiated });
      if (!this.deps.settings.read().detached) return 'attached';
      const win = this.winRef;
      if (!win || win.isDestroyed() || !this.presentationReady || !this.visible) return 'stale-context';
      this.deps.sendToWindow(win, this.deps.commandChannel, command);
      return 'routed';
    }
    const hostSessionId = commandHostSessionId(command);
    const remotePreview = command.type === 'open-web-browser' && command.pluginPreview?.remoteCard !== undefined;
    const holdPreview = (): RsbWindowCommandRouteResult | undefined => {
      if (!this.returning || command.type !== 'open-web-browser' || !command.pluginPreview) return;
      if (remotePreview) return 'stale-context';
      this.enqueueDeferredCommand(command);
      return 'queued';
    };
    const held = holdPreview();
    if (held) return held;
    const canDispatch = () => this.canDispatchCommand(command) && (!remotePreview ||
      (this.lastReportedContext?.available === true && this.lastReportedContext.sessionId === hostSessionId));
    if (remotePreview && !canDispatch()) return 'stale-context';
    if (!allowOpen) {
      const windowReady =
        this.winRef &&
        !this.winRef.isDestroyed() &&
        this.presentationReady &&
        this.visible;
      if (windowReady && canDispatch()) {
        if (remotePreview) this.submitHostContext();
        this.deps.sendToWindow(this.winRef!, this.deps.commandChannel, command);
        return 'routed';
      }
      if (remotePreview) return 'stale-context';
      this.enqueueDeferredCommand(command);
      return 'queued';
    }
    const adopted = remotePreview ? undefined : this.adoptHostSession(hostSessionId);
    if (adopted) await adopted;
    if (!this.deps.settings.read().detached) return 'attached';
    const heldAfterAdopt = holdPreview();
    if (heldAfterAdopt) return heldAfterAdopt;
    const closedDuringAdoption = this.pendingFullscreenHide && this.pendingFullscreenHide !== closingAtRequest;
    if (closedDuringAdoption || !this.stillOwnsHost(hostSessionId)) {
      this.enqueueDeferredCommand(command);
      return 'queued';
    }
    if (!canDispatch()) {
      this.enqueueDeferredCommand(command);
      if (!this.pendingFullscreenHide && hostSessionId && this.pinnedSessionId === hostSessionId) {
        if (!this.isOpen() || !this.presentationReady) {
          this.open({
            userInitiated,
            sessionId: hostSessionId,
          });
        } else {
          void this.waitForHostSession(hostSessionId).catch(() => {
          });
        }
      }
      return 'queued';
    }

    if (allowOpen && (this.pendingFullscreenHide || !this.isOpen() || !this.presentationReady)) {
      const holdPin =
        !remotePreview &&
        Boolean(hostSessionId) &&
        this.lastContext?.available &&
        this.lastContext.sessionId === hostSessionId &&
        this.pinnedSessionId !== hostSessionId;
      if (holdPin) this.pinnedSessionId = hostSessionId;
      try {
        await this.ensureOpenForAutomation({ userInitiated });
      } catch (err) {
        if (holdPin && this.pinnedSessionId === hostSessionId) this.clearPinnedSession();
        if (!this.deps.settings.read().detached) return 'attached';
        if (!canDispatch()) return 'stale-context';
        throw err;
      }
      if (holdPin && this.pinnedSessionId === hostSessionId) this.clearPinnedSession();
    }

    if (!this.deps.settings.read().detached) return 'attached';
    const heldBeforeDelivery = holdPreview();
    if (heldBeforeDelivery) return heldBeforeDelivery;
    if (!canDispatch() || (remotePreview && !this.visible)) return 'stale-context';
    const windowReady = this.winRef && !this.winRef.isDestroyed() && this.presentationReady;
    if (!windowReady) {
      if (!allowOpen) {
        this.enqueueDeferredCommand(command);
        return 'queued';
      }
      return 'stale-context';
    }

    const win = this.winRef;
    if (!win || win.isDestroyed()) return 'stale-context';
    if (remotePreview) this.submitHostContext();
    this.deps.sendToWindow(win, this.deps.commandChannel, command);
    return 'routed';
  }

  getHostWebContents(): WebContents | null {
    if (
      this.deps.settings.read().detached &&
      this.visible &&
      this.winRef &&
      !this.winRef.isDestroyed()
    ) {
      return this.winRef.webContents;
    }
    const main = this.deps.getMainWindow();
    return main && !main.isDestroyed() ? main.webContents : null;
  }

  getReadOnlyHostWebContents(): WebContents | null {
    if (
      this.deps.settings.read().detached &&
      this.rendererReady &&
      this.winRef &&
      !this.winRef.isDestroyed()
    ) {
      return this.winRef.webContents;
    }
    return this.getHostWebContents();
  }

  getSidebarWebContents(): WebContents | null {
    return this.winRef && !this.winRef.isDestroyed()
      ? this.winRef.webContents
      : null;
  }

  getVisibleSidebarWebContents(): WebContents | null {
    return this.visible && this.winRef && !this.winRef.isDestroyed()
      ? this.winRef.webContents
      : null;
  }

  isOpen(): boolean {
    return (
      this.winRef !== null &&
      !this.winRef.isDestroyed() &&
      this.visible
    );
  }

  private ensureWindow(): BrowserWindow | null {
    if (this.winRef && !this.winRef.isDestroyed()) return this.winRef;
    let win: BrowserWindow;
    try {
      win = this.deps.createWindow();
    } catch (error) {
      this.resetWindowState();
      this.deps.log.warn('right-sidebar window creation failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    this.winRef = win;
    this.rendererReady = false;
    this.presentationReady = false;
    this.visible = false;
    this.destroyingWindow = false;
    win.webContents.setBackgroundThrottling(false);

    win.on('close', (event) => {
      if (this.destroyingWindow || this.disposed) return;
      event.preventDefault();
      if (this.deps.canCloseWindow?.() === false) {
        this.deps.log.warn('right-sidebar window close blocked by active browser popup');
        return;
      }
      this.hideWindow(win);
    });
    win.on('closed', () => this.onClosed(win));
    win.on('leave-full-screen', () => {
      if (win === this.winRef) this.pendingFullscreenHide?.finish();
    });
    win.on('show', () => this.onNativeVisibilityChanged(win, true));
    win.on('restore', () => this.onNativeVisibilityChanged(win, true));
    win.on('hide', () => this.onNativeVisibilityChanged(win, false));
    win.on('minimize', () => this.onNativeVisibilityChanged(win, false));
    win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) this.onRendererReloadStarted(win);
    });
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

  private showWindow(win: BrowserWindow, shouldFocus: boolean): void {
    if (this.pinnedSessionId && this.lastContext?.sessionId !== this.pinnedSessionId) {
      this.pendingOpen = true;
      this.pendingOpenShouldFocus = shouldFocus;
      this.broadcast();
      return;
    }
    this.clearOpenTimeout();
    this.clearPrewarmTimeout();
    this.pendingOpen = false;
    this.pendingOpenShouldFocus = shouldFocus;
    this.deps.onWindowWillShow?.(win);
    this.visible = true;
    if (win.isMinimized()) win.restore();
    win.webContents.setBackgroundThrottling(true);
    if (shouldFocus) {
      win.show();
      win.focus();
    } else {
      win.showInactive();
    }
    broadcastWindowHiddenState(win);
    this.deps.sendToWindow(win, RSB_WINDOW_VISIBILITY_CHANGED_CHANNEL, { visible: true });
    this.flushDeferredCommandsToDetachedHost();
    if (this.lastContext) this.rememberLastHostSession(this.lastContext);
    this.broadcast();
  }

  private hideWindow(win: BrowserWindow, opts: { userClose?: boolean } = {}): void {
    this.clearOpenTimeout();
    this.clearPrewarmTimeout();
    this.pendingOpen = false;
    this.pendingOpenShouldFocus = true;
    if (this.pendingFullscreenHide) return;
    if (process.platform === 'darwin' && win.isFullScreen()) {
      const finish = () => {
        if (this.pendingFullscreenHide?.finish !== finish) return;
        this.clearFullscreenHide();
        if (win === this.winRef && !win.isDestroyed()) this.finishHide(win, opts);
      };
      const timer = setTimeout(finish, LEAVE_FULLSCREEN_TIMEOUT_MS);
      timer.unref?.();
      this.pendingFullscreenHide = { timer, finish };
      win.setFullScreen(false);
      return;
    }
    this.finishHide(win, opts);
  }

  private clearFullscreenHide(): void {
    if (!this.pendingFullscreenHide) return;
    clearTimeout(this.pendingFullscreenHide.timer);
    this.pendingFullscreenHide = null;
  }

  private finishHide(win: BrowserWindow, opts: { userClose?: boolean }): void {
    this.visible = false;
    this.deps.onWindowHidden?.(win);
    if (win.isVisible()) win.hide();
    broadcastWindowHiddenState(win);
    try {
      this.deps.sendToWindow(win, RSB_WINDOW_VISIBILITY_CHANGED_CHANNEL, { visible: false });
    } catch {
    }
    this.deps.settings.writePatch({ lastOpen: false });
    this.clearPinnedSession();
    this.broadcast(opts);
    this.deps.log.info('right-sidebar window hidden');
  }

  private onNativeVisibilityChanged(win: BrowserWindow, visible: boolean): void {
    if (win !== this.winRef || win.isDestroyed() || this.destroyingWindow || this.disposed) return;
    if (this.visible === visible && !this.pendingOpen) return;
    if (visible) {
      this.clearOpenTimeout();
      this.clearPrewarmTimeout();
      this.pendingOpen = false;
      this.deps.onWindowWillShow?.(win);
      this.visible = true;
    } else {
      this.visible = false;
      this.deps.onWindowHidden?.(win);
      this.clearPinnedSession();
    }
    try {
      this.deps.sendToWindow(win, RSB_WINDOW_VISIBILITY_CHANGED_CHANNEL, { visible });
    } catch {
    }
    if (visible) {
      this.flushDeferredCommandsToDetachedHost();
      if (this.lastContext) this.rememberLastHostSession(this.lastContext);
    }
    this.broadcast();
  }

  private onClosed(win: BrowserWindow): void {
    if (win !== this.winRef) return;
    this.resetWindowState();
  }

  private resetWindowState(): void {
    this.clearFullscreenHide();
    this.clearOpenTimeout();
    this.clearPrewarmTimeout();
    this.winRef = null;
    this.rendererReady = false;
    this.presentationReady = false;
    this.visible = false;
    this.returning = false;
    this.pendingOpen = false;
    this.pendingOpenShouldFocus = true;
    this.openFallbackExtended = false;
    this.destroyingWindow = false;
    this.clearPinnedSession();

    const waiters = this.readyWaiters.splice(0);
    for (const w of waiters) {
      clearTimeout(w.timeout);
      w.reject(new Error('right-sidebar window closed before ready'));
    }
    this.settleHostWaiters(null, false);

    if (this.deps.isQuitting()) return;
    this.deps.settings.writePatch({ lastOpen: false });
    this.broadcast();
    this.deps.log.info('right-sidebar window closed');
  }

  private scheduleOpenFallback(win: BrowserWindow, resetExtension = true): void {
    this.clearOpenTimeout();
    if (resetExtension) this.openFallbackExtended = false;
    this.openTimeout = setTimeout(() => {
      this.openTimeout = null;
      if (win !== this.winRef || win.isDestroyed() || !this.pendingOpen) return;
      if (!this.rendererReady) {
        if (
          !this.openFallbackExtended
          && (this.readyWaiters.length > 0 || this.hostWaiters.length > 0)
        ) {
          this.openFallbackExtended = true;
          this.scheduleOpenFallback(win, false);
          return;
        }
        this.invalidateWindow(win, 'renderer readiness timed out');
        return;
      }
      if (!this.visible) this.showWindow(win, this.pendingOpenShouldFocus);
    }, DEFAULT_OPEN_TIMEOUT_MS);
    this.openTimeout.unref?.();
  }

  private schedulePrewarmFallback(win: BrowserWindow): void {
    this.clearPrewarmTimeout();
    if (this.visible || this.pendingOpen) return;
    this.prewarmTimeout = setTimeout(() => {
      this.prewarmTimeout = null;
      if (win !== this.winRef || win.isDestroyed() || this.visible || this.pendingOpen) return;
      win.webContents.setBackgroundThrottling(true);
      this.deps.log.warn('right-sidebar prewarm timed out; keeping cached window');
    }, DEFAULT_PREWARM_TIMEOUT_MS);
    this.prewarmTimeout.unref?.();
  }

  private scheduleRecoveryStabilityReset(): void {
    this.clearRecoveryStabilityTimeout();
    if (this.automaticRecoveryAttempts === 0) return;
    this.recoveryStabilityTimeout = setTimeout(() => {
      this.recoveryStabilityTimeout = null;
      this.automaticRecoveryAttempts = 0;
    }, DEFAULT_RECOVERY_STABILITY_MS);
    this.recoveryStabilityTimeout.unref?.();
  }

  private clearOpenTimeout(): void {
    if (!this.openTimeout) return;
    clearTimeout(this.openTimeout);
    this.openTimeout = null;
  }

  private clearPrewarmTimeout(): void {
    if (!this.prewarmTimeout) return;
    clearTimeout(this.prewarmTimeout);
    this.prewarmTimeout = null;
  }

  private clearRecoveryStabilityTimeout(): void {
    if (!this.recoveryStabilityTimeout) return;
    clearTimeout(this.recoveryStabilityTimeout);
    this.recoveryStabilityTimeout = null;
  }

  private onRendererReloadStarted(win: BrowserWindow): void {
    if (win !== this.winRef || win.isDestroyed()) return;
    this.rendererReady = false;
    this.presentationReady = false;
    this.returning = false;
    if (this.pendingFullscreenHide) return;
    const shouldRestore = this.visible || this.pendingOpen;
    if (shouldRestore) {
      this.pendingOpen = true;
    }
    if (this.visible) {
      this.visible = false;
      this.deps.onWindowHidden?.(win);
      win.hide();
      broadcastWindowHiddenState(win);
    }
    win.webContents.setBackgroundThrottling(false);
    if (shouldRestore) {
      this.scheduleOpenFallback(win);
      return;
    }
    this.schedulePrewarmFallback(win);
  }

  private invalidateWindow(win: BrowserWindow, reason: string): void {
    if (win !== this.winRef || win.isDestroyed()) return;
    const reopen = !this.pendingFullscreenHide && (this.pendingOpen || this.visible);
    const reopenShouldFocus = this.pendingOpenShouldFocus;
    this.deps.log.warn('right-sidebar cached window invalidated', { reason, reopen });
    this.destroyCachedWindow();
    if (!reopen || this.disposed) return;
    if (this.automaticRecoveryAttempts >= MAX_AUTOMATIC_RECOVERY_ATTEMPTS) {
      this.deps.log.error('right-sidebar automatic recovery exhausted', { reason });
      return;
    }
    this.automaticRecoveryAttempts += 1;
    this.pendingOpen = true;
    this.pendingOpenShouldFocus = reopenShouldFocus;
    const replacement = this.ensureWindow();
    if (!replacement) {
      this.pendingOpen = false;
      this.pendingOpenShouldFocus = true;
      return;
    }
    this.scheduleOpenFallback(replacement);
  }

  private destroyCachedWindow(): void {
    const win = this.winRef;
    if (!win || win.isDestroyed()) {
      this.resetWindowState();
      return;
    }
    this.resetWindowState();
    this.destroyingWindow = true;
    try {
      if (!win.isDestroyed()) win.destroy();
    } finally {
      this.destroyingWindow = false;
    }
  }

  private disposeCachedWindow(): void {
    this.destroyCachedWindow();
    this.broadcast();
    this.deps.log.info('right-sidebar window disposed (merged back to main)');
  }

  private sendTabHandoffToAttachedHost(handoff?: RsbWindowTabHandoff): void {
    const channel = this.deps.tabHandoffChannel;
    const main = this.deps.getMainWindow();
    const filtered = this.filterTabHandoffForCurrentContext(handoff, true);
    if (!channel || !main || main.isDestroyed() || !filtered) return;
    this.deps.sendToWindow(main, channel, filtered);
  }

  private queueTabHandoffToDetachedHost(handoff?: RsbWindowTabHandoff): void {
    this.pendingDetachedTabHandoff = this.filterTabHandoffForCurrentContext(handoff);
    if (this.presentationReady) this.flushTabHandoffToDetachedHost();
  }

  private flushTabHandoffToDetachedHost(): void {
    const channel = this.deps.tabHandoffChannel;
    const win = this.winRef;
    const handoff = this.filterTabHandoffForCurrentContext(
      this.pendingDetachedTabHandoff ?? undefined,
    );
    if (!channel || !win || win.isDestroyed() || !this.presentationReady || !handoff) return;
    this.pendingDetachedTabHandoff = null;
    this.deps.sendToWindow(win, channel, handoff);
  }

  private filterTabHandoffForCurrentContext(
    handoff?: RsbWindowTabHandoff,
    allowStaleSession = false,
  ): RsbWindowTabHandoff | null {
    if (!handoff) return null;

    const currentSessionId = this.lastContext?.available ? this.lastContext.sessionId : null;
    const snapshots = handoff.snapshots.filter(
      (snapshot) =>
        !snapshot.persistable &&
        (allowStaleSession || (currentSessionId !== null && snapshot.sessionId === currentSessionId)),
    );
    return snapshots.length > 0 ? { snapshots } : null;
  }

  private adoptHostSession(sessionId: string, retrying = false): void | Promise<void> {
    if (!sessionId) return;
    if (!retrying && this.lastContext?.available && this.lastContext.sessionId === sessionId) {
      if (this.pinnedSessionId && this.pinnedSessionId !== sessionId) {
        this.replacePinnedSession(null);
      } else if (this.pinnedSessionId === sessionId) {
        this.clearPinnedSession();
      }
      return;
    }
    if (this.pinnedSessionId !== sessionId) this.replacePinnedSession(sessionId);
    const cached = this.knownContexts.get(sessionId);
    const needsFreshBotOwner = cached?.botOwner !== undefined && !!this.deps.resolveHostContext;
    if (cached && !needsFreshBotOwner) {
      this.applyAdoptedContext(cached);
      return;
    }
    let pending: ReturnType<NonNullable<RsbWindowControllerDeps['resolveHostContext']>> | undefined;
    try {
      pending = this.deps.resolveHostContext?.(sessionId);
    } catch {
      this.finishAdoptHostSession(sessionId, null, cached, true);
      return;
    }
    if (pending && typeof (pending as Promise<RsbWindowContext | null>).then === 'function') {
      return Promise.resolve(pending).then(
        (resolved) => {
          if (this.disposed) return;
          if (resolved) this.rememberContext(resolved);
          if (this.pinnedSessionId !== sessionId) return;
          this.finishAdoptHostSession(sessionId, resolved, cached);
        },
        () => {
          if (this.disposed || this.pinnedSessionId !== sessionId) return;
          this.finishAdoptHostSession(sessionId, null, cached, true);
        },
      );
    }
    this.finishAdoptHostSession(sessionId, (pending as RsbWindowContext | null | undefined) ?? null, cached);
  }

  private finishAdoptHostSession(
    sessionId: string,
    resolved: RsbWindowContext | null,
    cached?: RsbWindowContext,
    retryOnFailure = false,
  ): void {
    if (!resolved) {
      if (cached) {
        this.applyAdoptedContext({ ...cached, botOwner: undefined });
        if (retryOnFailure) this.scheduleAdoptRetry(sessionId);
        else this.resetAdoptRetry();
        return;
      }
      this.scheduleAdoptRetry(sessionId);
      return;
    }
    this.resetAdoptRetry();
    this.rememberContext(resolved);
    this.applyAdoptedContext(resolved);
  }

  private pokeAdoptRetry(sessionId: string): void {
    if (this.disposed || this.pinnedSessionId !== sessionId) return;
    if (this.lastContext?.available && this.lastContext.sessionId === sessionId) return;
    if (this.adoptRetryAttempts >= MAX_ADOPT_RESOLVE_RETRIES) {
      this.adoptRetryAttempts = MAX_ADOPT_RESOLVE_RETRIES - 1;
    }
    this.scheduleAdoptRetry(sessionId);
  }

  private scheduleAdoptRetry(sessionId: string): void {
    if (this.disposed || this.pinnedSessionId !== sessionId) return;
    this.clearAdoptRetryTimer();
    this.adoptRetryAttempts += 1;
    const delay =
      this.adoptRetryAttempts > MAX_ADOPT_RESOLVE_RETRIES
        ? ADOPT_RESOLVE_SLOW_RETRY_MS
        : ADOPT_RESOLVE_RETRY_MS;
    this.adoptRetryTimer = setTimeout(() => {
      this.adoptRetryTimer = null;
      if (this.disposed || this.pinnedSessionId !== sessionId) return;
      void this.adoptHostSession(sessionId, true);
    }, delay);
  }

  private clearAdoptRetryTimer(): void {
    if (!this.adoptRetryTimer) return;
    clearTimeout(this.adoptRetryTimer);
    this.adoptRetryTimer = null;
  }

  private resetAdoptRetry(): void {
    this.clearAdoptRetryTimer();
    this.adoptRetryAttempts = 0;
  }

  private rememberContext(ctx: RsbWindowContext): void {
    if (!ctx.available || !ctx.sessionId) return;
    if (this.knownContexts.size >= MAX_KNOWN_CONTEXTS && !this.knownContexts.has(ctx.sessionId)) {
      const oldest = this.knownContexts.keys().next().value as string | undefined;
      if (oldest) this.knownContexts.delete(oldest);
    }
    this.knownContexts.set(ctx.sessionId, ctx);
  }

  private applyAdoptedContext(next: RsbWindowContext): void {
    this.lastContext = next;
    this.rememberLastHostSession(next);
    this.submitHostContext();
    this.revealPendingOpenIfHostReady();
    this.flushDeferredCommandsToDetachedHost();
    this.settleHostWaiters(next.sessionId, true);
  }

  private submitHostContext(): void {
    if (!this.lastContext || !this.winRef || this.winRef.isDestroyed()) return;
    if (!this.presentationReady) return;
    this.deps.sendToWindow(this.winRef, this.deps.contextChannel, this.lastContext);
  }

  private revealPendingOpenIfHostReady(): void {
    if (
      !this.pendingOpen ||
      !this.winRef ||
      this.winRef.isDestroyed() ||
      !this.presentationReady
    ) {
      return;
    }
    if (this.pinnedSessionId && this.lastContext?.sessionId !== this.pinnedSessionId) return;
    this.showWindow(this.winRef, this.pendingOpenShouldFocus);
  }

  private waitForHostSession(sessionId: string): Promise<void> {
    if (this.lastContext?.available && this.lastContext.sessionId === sessionId) {
      this.adoptHostSession(sessionId);
      return Promise.resolve();
    }
    const adopted = this.adoptHostSession(sessionId);
    if (adopted) {
      return adopted.then(() => {
        if (this.lastContext?.available && this.lastContext.sessionId === sessionId) return;
        if (this.pinnedSessionId !== sessionId) {
          return Promise.reject(new Error('right-sidebar host context wait cancelled'));
        }
        return this.queueHostWaiter(sessionId);
      });
    }
    if (this.lastContext?.available && this.lastContext.sessionId === sessionId) {
      return Promise.resolve();
    }
    return this.queueHostWaiter(sessionId);
  }

  private queueHostWaiter(sessionId: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        const idx = this.hostWaiters.findIndex((w) => w.timeout === timeout);
        if (idx >= 0) this.hostWaiters.splice(idx, 1);
        reject(new Error(`right-sidebar host context not ready for ${sessionId}`));
        this.releaseUnresolvedHostPin(sessionId);
      }, READY_TIMEOUT_MS);
      this.hostWaiters.push({ sessionId, resolve, reject, timeout });
    });
  }

  private releaseUnresolvedHostPin(sessionId: string): void {
    if (this.pinnedSessionId !== sessionId) return;
    if (this.hostWaiters.some((waiter) => waiter.sessionId === sessionId)) return;
    if (this.readyWaiters.some((waiter) => waiter.sessionId === sessionId)) return;
    this.clearPinnedSession();
    this.cancelPendingOpen();
  }

  private settleHostWaiters(sessionId: string | null, ok: boolean): void {
    if (this.hostWaiters.length === 0) return;
    const remaining: typeof this.hostWaiters = [];
    for (const waiter of this.hostWaiters) {
      if (sessionId && waiter.sessionId !== sessionId) {
        remaining.push(waiter);
        continue;
      }
      clearTimeout(waiter.timeout);
      if (ok) waiter.resolve();
      else waiter.reject(new Error('right-sidebar host context wait cancelled'));
    }
    this.hostWaiters = remaining;
  }

  private rememberLastHostSession(
    ctx: RsbWindowContext,
    opts: { onlyIfShowing?: boolean } = {},
  ): void {
    if (opts.onlyIfShowing && !this.visible && !this.pendingOpen) return;
    if (!ctx.available || !ctx.sessionId) return;
    if (this.lastHostSessionId === ctx.sessionId) return;
    this.lastHostSessionId = ctx.sessionId;
    this.broadcast();
  }

  private clearPinnedSession(): void {
    this.resetAdoptRetry();
    this.pinnedSessionId = null;
  }

  private replacePinnedSession(next: string | null): void {
    const previous = this.pinnedSessionId;
    if (previous && previous !== next) {
      this.settleHostWaiters(previous, false);
      this.rejectReadyWaiters(previous);
    }
    this.resetAdoptRetry();
    this.pinnedSessionId = next;
  }

  private rejectReadyWaiters(sessionId?: string): void {
    if (this.readyWaiters.length === 0) return;
    const remaining: typeof this.readyWaiters = [];
    for (const waiter of this.readyWaiters) {
      if (sessionId && waiter.sessionId !== sessionId) {
        remaining.push(waiter);
        continue;
      }
      clearTimeout(waiter.timeout);
      waiter.reject(new Error('right-sidebar host context wait cancelled'));
    }
    this.readyWaiters = remaining;
  }

  private stillOwnsHost(sessionId: string): boolean {
    if (!sessionId) return false;
    return (
      this.pinnedSessionId === sessionId ||
      Boolean(this.lastContext?.available && this.lastContext.sessionId === sessionId)
    );
  }

  private canDispatchCommand(cmd: RsbWindowCommand): boolean {
    return Boolean(
      this.lastContext?.available &&
        this.lastContext.sessionId &&
        this.lastContext.sessionId === commandHostSessionId(cmd),
    );
  }

  private enqueueDeferredCommand(command: RsbWindowCommand): void {
    const hostSessionId = commandHostSessionId(command);
    const queue = this.deferredCommands.get(hostSessionId);
    if (
      command.type === 'ensure-orca-workers-tab' &&
      command.focusWorkerSessionId === undefined &&
      command.searchJump === undefined &&
      queue &&
      segmentAfterLastOrcaClose(queue).some(
        (queued) => queued.type === 'ensure-orca-workers-tab',
      )
    ) {
      return;
    }
    const serialized = JSON.stringify(command);
    if (queue && queue.length > 0 && JSON.stringify(queue[queue.length - 1]) === serialized) {
      return;
    }
    if (!queue && this.deferredCommands.size >= MAX_DEFERRED_SESSIONS) {
      const oldest = this.deferredCommands.keys().next().value as string | undefined;
      if (oldest) this.deferredCommands.delete(oldest);
    }
    let next = queue ?? [];
    if (command.type === 'open-turn-review') {
      next = next.filter(
        (queued) =>
          !(queued.type === 'open-turn-review' && queued.sessionId === command.sessionId),
      );
    }
    if (next.length >= MAX_DEFERRED_COMMANDS_PER_SESSION) {
      const dropped = next.shift();
      this.deps.log.warn(
        `right-sidebar deferred queue overflow, dropping oldest command type=${dropped?.type ?? 'unknown'}`,
      );
    }
    next.push(command);
    this.deferredCommands.set(hostSessionId, next);
  }

  private flushDeferredCommands(
    isHostAlive: () => boolean,
    send: (command: RsbWindowCommand) => void,
    sessionId = this.lastContext?.available ? this.lastContext.sessionId : null,
    canSend: (command: RsbWindowCommand) => boolean = () => true,
  ): void {
    if (!sessionId) return;
    const queue = this.deferredCommands.get(sessionId);
    if (!queue || queue.length === 0) return;
    this.deferredCommands.delete(sessionId);
    const remaining: RsbWindowCommand[] = [];
    for (let i = 0; i < queue.length; i += 1) {
      if (!isHostAlive()) {
        remaining.push(...queue.slice(i));
        break;
      }
      const command = queue[i];
      if (canSend(command)) send(command);
      else remaining.push(command);
    }
    if (remaining.length > 0) {
      this.deferredCommands.set(sessionId, [...remaining, ...(this.deferredCommands.get(sessionId) ?? [])]);
    }
  }

  private flushDeferredCommandsToDetachedHost(): void {
    if (
      !this.deps.settings.read().detached ||
      this.returning ||
      !this.presentationReady ||
      !this.visible ||
      !this.winRef ||
      this.winRef.isDestroyed()
    ) {
      return;
    }
    this.flushDeferredCommands(
      () => Boolean(
        this.winRef &&
          !this.winRef.isDestroyed() &&
          this.visible &&
          !this.destroyingWindow &&
          !this.disposed,
      ),
      (command) => this.deps.sendToWindow(this.winRef!, this.deps.commandChannel, command),
    );
  }

  private flushDeferredCommandsToAttachedHost(sessionId?: string | null): void {
    if (this.deps.settings.read().detached) return;
    const main = this.deps.getMainWindow();
    if (!main || main.isDestroyed()) return;
    const focusedSessionId =
      sessionId ??
      (this.lastReportedContext?.available ? this.lastReportedContext.sessionId : null);
    const sessions = sessionId ? [sessionId] : [...this.deferredCommands.keys()];
    for (const targetSessionId of sessions) {
      this.flushDeferredCommands(
        () => !main.isDestroyed(),
        (command) => this.deps.sendToWindow(main, this.deps.commandChannel, command),
        targetSessionId,
        (command) => targetSessionId === focusedSessionId ||
          (command.type === 'open-web-browser' && Boolean(command.pluginPreview) && !command.pluginPreview?.remoteCard),
      );
    }
  }

  private broadcast(opts: { userClose?: boolean } = {}): void {
    const s = this.deps.settings.read();
    this.deps.broadcastState({
      detached: s.detached,
      open: this.isOpen() || this.pendingOpen,
      ...(this.lastHostSessionId ? { hostSessionId: this.lastHostSessionId } : {}),
      ...(opts.userClose === false ? { userClose: false } : {}),
    });
  }

  private cancelPendingOpen(): void {
    const advertisedPending = this.pendingOpen && !this.visible;
    this.pendingOpen = false;
    this.pendingOpenShouldFocus = true;
    this.clearOpenTimeout();
    this.rejectReadyWaiters();
    if (advertisedPending) this.broadcast({ userClose: false });
  }
}
