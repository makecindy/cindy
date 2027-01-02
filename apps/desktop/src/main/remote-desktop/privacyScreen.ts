import { app, BrowserWindow, dialog, screen, session } from 'electron';
import { release } from 'node:os';
import { desktopDiagnosticCode } from '../../shared/remoteDesktopDiagnostics';
import { createLogger } from '../logger';
import { trackIsolatedRenderer } from '../isolatedRendererRegistry';
import { t } from '../i18n.desktop';
import {
  PRIVACY_SCREEN_DRIFT_INTERVAL_MS,
  PRIVACY_SCREEN_DRIFT_POSITIONS,
  privacyScreenDriftCss,
  privacyScreenHtml,
} from './privacyScreenHtml';
import { watchPrivacyInput, type PrivacyInputMonitor } from './privacyInput';
import { loadWindowsTaskbarNative } from '../windowsTaskbarNative';
import { scheduleMainAppPresenceRestore } from '../appPresence';
import { configureMacPrivacyMask } from '../macosDesktopBlur';
import { setAwayCoverActive, setLocalPrivacyScreenActive } from './privacyScreenPresence';

const AWAY_MASK_OPACITY = 0.99;
const MAX_MASK_LAYOUT_PASSES = 3;

export type PrivacyInputWatcher = (
  localInput: () => void,
  failed: (recoverable?: boolean) => void,
  pointer: () => void,
  maskWindowIds?: readonly number[],
) => Promise<PrivacyInputMonitor>;

const WAKE_INTERVAL_MS = 8_000;
export const PRIVACY_REARM_INTERVAL_MS = 30_000;
export const PRIVACY_CONFIRM_TIMEOUT_MS = 30_000;

const log = createLogger('remote-desktop:privacy');

const pageUrl = (html: string) => `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

const WINDOWS_11_FIRST_BUILD = 22_000;

const windowsTaskbarWorkaround = () =>
  process.platform === 'win32' && Number(release().split('.')[2]) >= WINDOWS_11_FIRST_BUILD;

type WindowsShell = Awaited<ReturnType<typeof loadWindowsTaskbarNative>>;
type DriftCssOperation = 'insertion' | 'removal';
type DriftCssState = { key?: string; failures: Set<DriftCssOperation> };

const DRIFT_CSS_FAILURE_CODES = {
  insertion: 'DRIFT_CSS_INSERT_FAILED',
  removal: 'DRIFT_CSS_REMOVE_FAILED',
} as const;

export class PrivacyScreen {
  private windows: BrowserWindow[] = [];
  private readonly maskDisplays = new WeakMap<BrowserWindow, number>();
  private readonly retired = new WeakSet<BrowserWindow>();
  private readonly driftCss = new WeakMap<BrowserWindow, DriftCssState>();
  private generation = 0;
  private stopCount = 0;
  private inputGeneration = 0;
  private windowGeneration = 0;
  private driftGeneration = 0;
  private driftStep = 0;
  private driftTimer: ReturnType<typeof setTimeout> | null = null;
  private partitionConfigured = false;
  private confirming = false;
  private disconnecting = false;
  private holdingInput = false;
  private lowered = false;
  private shown = false;
  private preparing: Promise<void> | null = null;
  private covering: Promise<unknown> = Promise.resolve();
  private rearmedAt = Number.NEGATIVE_INFINITY;
  private monitor: PrivacyInputMonitor | null = null;
  private page = '';
  private wokenAt = Number.NEGATIVE_INFINITY;
  get active(): boolean {
    return this.windows.length > 0;
  }
  constructor(
    private readonly excluded: (ids: number[]) => void,
    private readonly stopped: () => void | false | Promise<void | false>,
    private readonly suspendInput: () => Promise<() => Promise<void>>,
    private readonly watchInput: PrivacyInputWatcher = (
      localInput,
      failed,
      pointer,
      maskWindowIds,
    ) =>
      watchPrivacyInput(localInput, () => failed(true), undefined, pointer, maskWindowIds),
    private readonly options: {
      html?: () => string | Promise<string>;
      nonActivating?: boolean;
      heldInput?: () => void;
      failed?: () => void | Promise<void>;
      confirmTimeoutMs?: number;
    } = {},
  ) {}
  private async disconnect(
    generation: number,
    end: () => void | false | Promise<void | false> = this.stopped,
  ): Promise<void> {
    if (generation !== this.generation || this.disconnecting) return;
    this.disconnecting = true;
    const ending = ++this.generation;
    this.inputGeneration++;
    this.driftGeneration++;
    this.clearDriftTimer();
    let keep = false;
    try {
      await this.monitor?.stop();
      if (ending !== this.generation) return;
      this.monitor = null;
      keep = (await end()) === false;
    } catch {
      log.warn('privacy disconnect failed');
    } finally {
      if (ending === this.generation) {
        this.disconnecting = false;
        if (keep) this.scheduleDrift(ending);
        else this.stop();
      }
    }
  }
  private get requiresCoverage(): boolean {
    return process.platform === 'win32' && !this.options.nonActivating;
  }
  private get macSession(): boolean {
    return process.platform === 'darwin' && !this.options.nonActivating;
  }

  invalidateCoverage(): boolean {
    if (!this.requiresCoverage || !this.active) return false;
    void this.lost(this.generation);
    return true;
  }

  private async lost(generation: number): Promise<void> {
    if (!this.requiresCoverage) return this.disconnect(generation, this.options.failed ?? this.stopped);
    if (generation !== this.generation || this.disconnecting) return;
    this.disconnecting = true;
    this.shown = false;
    const ending = ++this.generation;
    this.inputGeneration++;
    try {
      await this.options.failed?.();
    } catch {
      log.warn('privacy failure termination failed');
    } finally {
      if (ending === this.generation) this.stop();
    }
  }
  private async confirmExit(window: BrowserWindow, generation: number): Promise<void> {
    if (this.confirming || generation !== this.generation || window.isDestroyed()) return;
    this.confirming = true;
    let resumeInput: (() => Promise<void>) | undefined;
    const dialogAbort = new AbortController();
    const cancelDialog = () => dialogAbort.abort();
    const timeoutMs = this.options.confirmTimeoutMs ?? PRIVACY_CONFIRM_TIMEOUT_MS;
    let confirmTimer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let masks: BrowserWindow[] = [];
    try {
      resumeInput = await this.suspendInput();
      if (generation !== this.generation || !this.monitor) return;
      await this.monitor.confirm();
      if (generation !== this.generation || window.isDestroyed()) return;
      masks = this.windows.filter((candidate) => !candidate.isDestroyed());
      window.setFocusable(true);
      for (const mask of masks) {
        if (!mask.isDestroyed()) mask.setIgnoreMouseEvents(false);
      }
      if (process.platform !== 'win32') app.focus({ steal: true });
      window.focus();
      window.once('closed', cancelDialog);
      if (timeoutMs > 0) {
        confirmTimer = setTimeout(() => {
          timedOut = true;
          dialogAbort.abort();
        }, timeoutMs);
        confirmTimer.unref?.();
      }
      const { response } = await dialog.showMessageBox(window, {
        type: 'question',
        message: t('privacyExit.title'),
        detail: t('privacyExit.detail'),
        buttons: [t('privacyExit.cancel'), t('privacyExit.disconnect')],
        defaultId: 0,
        cancelId: 0,
        signal: dialogAbort.signal,
        noLink: true,
      });
      if (confirmTimer) {
        clearTimeout(confirmTimer);
        confirmTimer = undefined;
      }
      if (!window.isDestroyed()) window.removeListener('closed', cancelDialog);
      if (response === 1 && generation === this.generation && !dialogAbort.signal.aborted) {
        resumeInput = undefined;
        await this.disconnect(generation);
      }
    } catch (error) {
      if (dialogAbort.signal.aborted && generation === this.generation) {
        if (timedOut) log.info('privacy exit confirmation timed out');
      } else {
        log.warn('privacy exit confirmation failed', error);
        if (generation === this.generation) {
          resumeInput = undefined;
          await this.lost(generation);
        }
      }
    } finally {
      if (confirmTimer) clearTimeout(confirmTimer);
      if (!window.isDestroyed()) window.removeListener('closed', cancelDialog);
      if (generation === this.generation) {
        try {
          if (!window.isDestroyed()) {
            window.setFocusable(false);
            configureMacPrivacyMask(window, this.lowered);
          }
          await resumeInput?.();
          resumeInput = undefined;
          if (generation === this.generation) {
            this.confirming = false;
            await this.monitor?.resume();
          }
          if (generation === this.generation && !this.confirming && !this.holdingInput) {
            const taskbar = windowsTaskbarWorkaround();
            for (const mask of masks) {
              if (!mask.isDestroyed()) {
                mask.setIgnoreMouseEvents(true);
                if (taskbar) mask.setOpacity(1);
              }
            }
          }
        } catch {
          if (generation === this.generation) {
            resumeInput = undefined;
            await this.lost(generation);
          }
        }
      }
      await resumeInput?.();
    }
  }
  async set(enabled: boolean, current: () => boolean): Promise<void> {
    if (!enabled) {
      this.stop();
      return;
    }
    if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
    const stopCount = this.stopCount;
    while (this.preparing) {
      const pending = this.preparing;
      try {
        await pending;
      } catch (error) {
        if (this.stopCount !== stopCount || !current()) throw new Error('DESKTOP_LEASE_EXPIRED');
        if (!(error instanceof Error) || error.message !== 'DESKTOP_LEASE_EXPIRED') throw error;
      }
      if (this.stopCount !== stopCount || !current()) throw new Error('DESKTOP_LEASE_EXPIRED');
    }
    if (this.requiresCoverage && this.disconnecting) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    if (this.shown) {
      if (this.macSession) {
        await this.recheckCoverage();
        if (!current()) throw new Error('DESKTOP_LEASE_EXPIRED');
      }
      return;
    }
    const preparing = this.prepare(current);
    this.preparing = preparing;
    try {
      await preparing;
    } finally {
      if (this.preparing === preparing) this.preparing = null;
    }
  }
  private async prepare(current: () => boolean): Promise<void> {
    const generation = ++this.generation;
    const windowGeneration = ++this.windowGeneration;
    const created: BrowserWindow[] = [];
    const html = this.options.html
      ? await this.options.html()
      : privacyScreenHtml(t('privacyExit.status'), t('privacyExit.hint'));
    this.page = html;
    const taskbar = windowsTaskbarWorkaround();
    try {
      for (const display of screen.getAllDisplays())
        await this.createMask(display, html, windowGeneration, taskbar, (window) => {
          created.push(window);
          if (generation === this.generation) this.windows.push(window);
        });
      const windowsShell = process.platform === 'win32' ? await loadWindowsTaskbarNative() : null;
      if (!current() || generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
      let monitor: PrivacyInputMonitor | undefined;
      let ids: number[] = [];
      for (let pass = 0; ; pass++) {
        await this.reconcileMacMasks(generation, html, windowGeneration, taskbar, created);
        if (!current() || generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
        if (this.windows.some((window) => window.isDestroyed()))
          throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
        ids = this.windows.map((window) => Number(window.getMediaSourceId().split(':')[1]));
        if (!ids.length || ids.some((id) => !Number.isSafeInteger(id) || id <= 0))
          throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
        const watched = await this.watch(generation, ids);
        if (!current() || !watched.current() || generation !== this.generation) {
          watched.monitor.stop();
          throw new Error('DESKTOP_LEASE_EXPIRED');
        }
        if (this.windows.some((window) => window.isDestroyed())) {
          watched.monitor.stop();
          throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
        }
        if (this.macCoverageCurrent()) {
          monitor = watched.monitor;
          break;
        }
        this.inputGeneration++;
        void Promise.resolve(watched.monitor.stop()).catch(() => {});
        if (pass >= MAX_MASK_LAYOUT_PASSES) throw new Error('DESKTOP_DISPLAY_BUSY');
      }
      if (!monitor) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      this.monitor = monitor;
      this.excluded(ids);
      setLocalPrivacyScreenActive(this, true);
      for (const window of this.windows) this.showMask(window, windowsShell, taskbar);
      this.restoreMacCoverage();
      if (this.requiresCoverage) {
        const windows = [...this.windows];
        const handles = windows.map((window) => window.getNativeWindowHandle());
        const verified = await monitor.verifyCoverage?.(handles);
        if (!current() || generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
        const displays = screen.getAllDisplays();
        if (verified !== true || this.monitor !== monitor || displays.length !== windows.length ||
            windows.some((window, index) => {
              if (window.isDestroyed() || !window.isVisible() || !window.isAlwaysOnTop() ||
                  !window.getNativeWindowHandle().equals(handles[index])) return true;
              const target = displays.find((display) => display.id === this.maskDisplays.get(window))?.bounds;
              const actual = window.getBounds();
              return !target || actual.x !== target.x || actual.y !== target.y ||
                actual.width !== target.width || actual.height !== target.height;
            })) {
          throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
        }
      }
      this.shown = true;
      this.driftGeneration++;
      this.driftStep = 0;
      this.scheduleDrift(generation);
      if (this.options.nonActivating) setAwayCoverActive(this, true);
    } catch (error) {
      if (generation === this.generation) this.teardown();
      else {
        for (const window of created) this.retire(window);
      }
      throw error;
    }
  }
  private async reconcileMacMasks(
    generation: number,
    html: string,
    windowGeneration: number,
    taskbar: boolean,
    created: BrowserWindow[],
  ): Promise<void> {
    if (!this.macSession) return;
    for (let pass = 0; ; pass++) {
      const displays = screen.getAllDisplays();
      for (const window of [...this.windows]) {
        const id = this.maskDisplays.get(window);
        if (!window.isDestroyed() && displays.some((display) => display.id === id)) continue;
        this.retire(window);
        const index = created.indexOf(window);
        if (index >= 0) created.splice(index, 1);
      }
      const covered = new Set(
        this.windows
          .filter((window) => !window.isDestroyed())
          .map((window) => this.maskDisplays.get(window)),
      );
      const missing = displays.filter((display) => !covered.has(display.id));
      if (!missing.length) return;
      if (pass >= MAX_MASK_LAYOUT_PASSES) throw new Error('DESKTOP_DISPLAY_BUSY');
      for (const display of missing) {
        await this.createMask(display, html, windowGeneration, taskbar, (window) => {
          created.push(window);
          if (generation === this.generation) this.windows.push(window);
        });
        if (generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
      }
    }
  }
  private macCoverageCurrent(): boolean {
    if (!this.macSession) return true;
    const displays = screen.getAllDisplays();
    if (!displays.length) return false;
    for (const display of displays)
      if (!this.windows.some((window) =>
        !window.isDestroyed() && this.maskDisplays.get(window) === display.id)) return false;
    return this.windows.every((window) => {
      const id = this.maskDisplays.get(window);
      return !window.isDestroyed() && displays.some((display) => display.id === id);
    });
  }
  private sessionPartition(): Electron.Session {
    const partition = session.fromPartition('cindy-desktop-privacy', { cache: false });
    if (!this.partitionConfigured) {
      partition.setPermissionCheckHandler(() => false);
      partition.setPermissionRequestHandler((_webContents, _permission, callback) =>
        callback(false),
      );
      partition.webRequest.onBeforeRequest((details, callback) =>
        callback({ cancel: !details.url.startsWith('data:') }),
      );
      this.partitionConfigured = true;
    }
    return partition;
  }
  private async createMask(
    display: Electron.Display,
    html: string,
    windowGeneration: number,
    taskbar: boolean,
    register: (window: BrowserWindow) => void,
  ): Promise<BrowserWindow> {
    const nonActivating = this.options.nonActivating === true && process.platform === 'darwin';
    const window = new BrowserWindow({
      ...display.bounds,
      show: false,
      frame: false,
      roundedCorners: false,
      enableLargerThanScreen: true,
      acceptFirstMouse: true,
      focusable: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      ...(taskbar ? { transparent: true } : {}),
      backgroundColor: '#000000',
      ...(nonActivating ? { type: 'panel' } : {}),
      ...(process.platform === 'darwin' || process.platform === 'linux'
        ? { opacity: AWAY_MASK_OPACITY }
        : {}),
      webPreferences: {
        session: this.sessionPartition(),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        nodeIntegrationInWorker: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        experimentalFeatures: false,
        plugins: false,
        navigateOnDragDrop: false,
        devTools: false,
      },
    });
    this.maskDisplays.set(window, display.id);
    trackIsolatedRenderer(window.webContents, 'Remote desktop privacy screen');
    register(window);
    const relayout = (_event: unknown, changed: Electron.Display) => {
      if (window.isDestroyed() || changed.id !== display.id) return;
      try {
        window.setBounds(changed.bounds, false);
      } catch {
        this.maskFailed(window, windowGeneration, false);
      }
    };
    screen.on('display-metrics-changed', relayout);
    window.on('closed', () => {
      screen.removeListener('display-metrics-changed', relayout);
      this.maskFailed(window, windowGeneration, false);
    });
    if (this.requiresCoverage) {
      const lost = () => this.maskFailed(window, windowGeneration, false);
      window.on('hide', lost);
      window.on('minimize', lost);
      window.on('unresponsive', lost);
      window.on('always-on-top-changed', (_event, top) => { if (!top) lost(); });
    }
    window.setMenuBarVisibility(false);
    await window.loadURL(pageUrl(html));
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    window.webContents.on('before-mouse-event', (_event, input) => {
      if (windowGeneration === this.windowGeneration && this.holdingInput &&
          !this.monitor && input.type === 'mouseDown') this.options.heldInput?.();
    });
    window.setContentProtection(true);
    window.setIgnoreMouseEvents(!this.holdingInput);
    window.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      ...(nonActivating ? { skipTransformProcessType: true } : {}),
    });
    window.setAlwaysOnTop(true, this.lowered ? 'pop-up-menu' : 'screen-saver', 1);
    configureMacPrivacyMask(window, this.lowered);
    window.webContents.on('render-process-gone', () => {
      this.maskFailed(window, windowGeneration, true);
    });
    return window;
  }
  private watchLock(window: BrowserWindow): void {
    if (process.platform !== 'darwin' || !this.options.nonActivating) return;
    if (this.monitor?.watchLock && !this.monitor.watchLock(window.getNativeWindowHandle()))
      log.warn('Away mask native lock observation unavailable');
  }
  private showMask(window: BrowserWindow, windowsShell: WindowsShell | null, taskbar: boolean): void {
    const target = screen
      .getAllDisplays()
      .find((display) => display.id === this.maskDisplays.get(window))?.bounds;
    if (!target) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    this.watchLock(window);
    window.showInactive();
    window.setBounds(target, false);
    configureMacPrivacyMask(window, this.lowered);
    if (taskbar) window.setOpacity(1);
    if (windowsShell && !windowsShell.excludePrivacyMaskFromCapture(window.getNativeWindowHandle()))
      throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    log.debug('mask shown', {
      windowId: window.id,
      target,
      actual: window.getBounds(),
      visible: window.isVisible(),
      focused: window.isFocused(),
      alwaysOnTop: window.isAlwaysOnTop(),
    });
  }
  private retire(window: BrowserWindow): void {
    this.retired.add(window);
    this.windows = this.windows.filter((candidate) => candidate !== window);
    if (!window.isDestroyed()) window.destroy();
  }
  private restoreMacCoverage(): void {
    if (!this.macSession) return;
    const displays = screen.getAllDisplays();
    if (!displays.length) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    for (const { id, bounds } of displays) {
      const window = this.windows.find(
        (candidate) => !candidate.isDestroyed() && this.maskDisplays.get(candidate) === id,
      );
      if (!window) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      const covered = () => {
        if (window.isDestroyed() || !window.isVisible() || !window.isAlwaysOnTop()) return false;
        const actual = window.getBounds();
        return actual.x === bounds.x && actual.y === bounds.y &&
          actual.width === bounds.width && actual.height === bounds.height;
      };
      if (covered()) continue;
      if (!window.isAlwaysOnTop())
        window.setAlwaysOnTop(true, this.lowered ? 'pop-up-menu' : 'screen-saver', 1);
      this.showMask(window, null, false);
      if (!covered()) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    }
  }
  private serialize(task: () => Promise<void>): Promise<void> {
    const run = this.covering.then(async () => {
      await this.preparing?.catch(() => {});
      await task();
    });
    this.covering = run.catch(() => {});
    return run;
  }
  extend(): Promise<void> {
    if (this.invalidateCoverage()) return Promise.resolve();
    const generation = this.generation;
    return this.serialize(() => this.coverMissing(generation));
  }
  async recheckCoverage(): Promise<void> {
    const generation = this.generation;
    if (!this.active || this.disconnecting) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    try {
      await this.extend();
    } catch (error) {
      if (generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
      log.warn('Mac privacy mask recovery failed', { code: desktopDiagnosticCode(error) });
      await this.lost(generation);
      throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    }
    if (generation !== this.generation || !this.shown) throw new Error('DESKTOP_LEASE_EXPIRED');
  }
  private async coverMissing(generation: number, replacing?: BrowserWindow): Promise<void> {
    if (generation !== this.generation || !this.shown || this.disconnecting) return;
    const covered = new Set(
      this.windows
        .filter((window) => window !== replacing && !window.isDestroyed())
        .map((window) => this.maskDisplays.get(window)),
    );
    let missing = screen.getAllDisplays().filter((display) => !covered.has(display.id));
    if (!missing.length) {
      if (replacing) {
        this.retire(replacing);
        this.excluded(this.maskWindowIds());
      }
      this.restoreMacCoverage();
      return;
    }
    if (process.platform === 'linux') throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    const windowGeneration = this.windowGeneration;
    const taskbar = windowsTaskbarWorkaround();
    const created: BrowserWindow[] = [];
    try {
      for (let pass = 0; missing.length; pass++) {
        if (pass >= MAX_MASK_LAYOUT_PASSES) throw new Error('DESKTOP_DISPLAY_BUSY');
        for (const display of missing) {
          await this.createMask(display, this.page, windowGeneration, taskbar, (window) =>
            created.push(window),
          );
          if (generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
          covered.add(display.id);
        }
        if (!this.macSession) break;
        const displays = screen.getAllDisplays();
        for (const window of [...created]) {
          const id = this.maskDisplays.get(window);
          if (displays.some((display) => display.id === id)) continue;
          this.retire(window);
          created.splice(created.indexOf(window), 1);
          covered.delete(id);
        }
        missing = displays.filter((display) => !covered.has(display.id));
      }
      const windowsShell = process.platform === 'win32' ? await loadWindowsTaskbarNative() : null;
      if (generation !== this.generation || windowGeneration !== this.windowGeneration)
        throw new Error('DESKTOP_LEASE_EXPIRED');
      const ids = created.map((window) => Number(window.getMediaSourceId().split(':')[1]));
      if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0))
        throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      this.windows.push(...created);
      this.excluded(this.maskWindowIds());
      for (const window of created) this.showMask(window, windowsShell, taskbar);
      if (this.driftStep > 0) {
        const driftGeneration = this.driftGeneration;
        const step = this.driftStep;
        for (const window of created) void this.applyDriftToWindow(window, step, driftGeneration);
      }
      if (replacing) {
        this.retire(replacing);
        this.excluded(this.maskWindowIds());
      }
      this.restoreMacCoverage();
      log.info('masks added', { count: created.length });
    } catch (error) {
      for (const window of created) this.retire(window);
      if (generation === this.generation && this.windows.length) this.excluded(this.maskWindowIds());
      throw error;
    }
  }
  private maskFailed(window: BrowserWindow, windowGeneration: number, crashed: boolean): void {
    if (windowGeneration !== this.windowGeneration || this.retired.has(window)) return;
    if (this.invalidateCoverage()) return;
    const generation = this.generation;
    void this.serialize(async () => {
      if (generation !== this.generation || this.retired.has(window)) return;
      if (!this.shown) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      if (crashed && !window.isDestroyed()) {
        this.driftCss.delete(window);
        try {
          await window.loadURL(pageUrl(this.page));
          if (this.driftStep > 0) {
            void this.applyDriftToWindow(window, this.driftStep, this.driftGeneration);
          }
          log.warn('privacy mask page restarted');
          return;
        } catch {
        }
      }
      await this.coverMissing(generation, window);
      log.warn('privacy mask replaced');
    }).catch(async (error) => {
      log.warn('privacy mask could not be restored', error);
      if (generation === this.generation) await this.lost(generation);
    });
  }
  private maskWindowIds(): number[] {
    return this.windows
      .filter((window) => !window.isDestroyed())
      .map((window) => Number(window.getMediaSourceId().split(':')[1]))
      .filter((id) => Number.isSafeInteger(id) && id > 0);
  }
  private async watch(
    generation: number,
    maskWindowIds: readonly number[],
  ): Promise<{ monitor: PrivacyInputMonitor; current: () => boolean }> {
    const inputGeneration = ++this.inputGeneration;
    const current = () => generation === this.generation && inputGeneration === this.inputGeneration;
    const monitor = await this.watchInput(
      () => {
        if (!current()) return;
        if (this.requiresCoverage && !this.shown) {
          void this.lost(generation);
          return;
        }
        const window = this.windows.find((candidate) => !candidate.isDestroyed());
        if (window) void this.confirmExit(window, generation);
        else void this.monitor?.resume().catch(() => {});
      },
      (recoverable) => {
        if (!current()) return;
        if (this.requiresCoverage) void this.lost(generation);
        else if (recoverable) void this.rearm(generation);
        else void this.disconnect(generation);
      },
      () => {
        if (current()) this.wake();
      },
      maskWindowIds,
    );
    return { monitor, current };
  }
  private async rearm(generation: number): Promise<void> {
    if (generation !== this.generation || this.disconnecting) return;
    const gone = this.monitor;
    this.monitor = null;
    this.inputGeneration++;
    void Promise.resolve(gone?.stop()).catch(() => {});
    const now = Date.now();
    if (this.confirming || now - this.rearmedAt < PRIVACY_REARM_INTERVAL_MS)
      return this.lost(generation);
    this.rearmedAt = now;
    try {
      const { monitor, current } = await this.watch(generation, this.maskWindowIds());
      if (!current() || this.disconnecting || this.monitor) {
        void Promise.resolve(monitor.stop()).catch(() => {});
        return;
      }
      this.monitor = monitor;
      for (const win of this.windows) if (!win.isDestroyed()) this.watchLock(win);
      log.warn('privacy input guard restarted');
    } catch (error) {
      log.warn('privacy input guard could not restart', error);
      if (generation === this.generation) await this.lost(generation);
    }
  }

  holdInput(): void {
    this.holdingInput = true;
    for (const window of this.windows) if (!window.isDestroyed()) window.setIgnoreMouseEvents(false);
  }

  async releaseInput(): Promise<void> {
    this.inputGeneration++;
    const monitor = this.monitor;
    if (!monitor) return;
    this.monitor = null;
    await monitor.stop();
  }

  async rearmInput(): Promise<void> {
    if (!this.windows.length || this.monitor) return;
    const { monitor, current } = await this.watch(this.generation, this.maskWindowIds());
    if (!current() || !this.windows.length || this.monitor) {
      void Promise.resolve(monitor.stop()).catch(() => {});
      return;
    }
    this.monitor = monitor;
    for (const win of this.windows) if (!win.isDestroyed()) this.watchLock(win);
  }

  lowerForSystemPrompt(lowered: boolean): void {
    this.lowered = lowered;
    for (const window of this.windows)
      if (!window.isDestroyed()) {
        window.setAlwaysOnTop(true, lowered ? 'pop-up-menu' : 'screen-saver', 1);
        configureMacPrivacyMask(window, lowered);
      }
  }

  nativeWindowHandle(): Buffer | undefined {
    const window = this.windows.find((candidate) => !candidate.isDestroyed());
    return window?.getNativeWindowHandle();
  }

  private clearDriftTimer(): void {
    if (!this.driftTimer) return;
    clearTimeout(this.driftTimer);
    this.driftTimer = null;
  }

  private scheduleDrift(generation: number): void {
    this.clearDriftTimer();
    if (!this.shown || generation !== this.generation || this.disconnecting) return;
    this.driftTimer = setTimeout(() => {
      this.driftTimer = null;
      void this.advanceDrift(generation);
    }, PRIVACY_SCREEN_DRIFT_INTERVAL_MS);
    this.driftTimer.unref?.();
  }

  private logDriftCssResult(
    window: BrowserWindow,
    state: DriftCssState,
    operation: DriftCssOperation,
    failure?: { error: unknown },
  ): void {
    if (window.isDestroyed() || this.driftCss.get(window) !== state) return;
    if (!failure) {
      if (state.failures.delete(operation)) log.info(`privacy mask drift CSS ${operation} recovered`);
      return;
    }
    const { error } = failure;
    if (error instanceof Error && (
      error.name === 'AbortError' || ('code' in error && error.code === 'ERR_ABORTED')
    )) return;
    if (state.failures.has(operation)) return;
    state.failures.add(operation);
    log.warn(`privacy mask drift CSS ${operation} failed`, { code: DRIFT_CSS_FAILURE_CODES[operation] });
  }

  private async removeDriftCss(window: BrowserWindow, state: DriftCssState, key: string): Promise<void> {
    try {
      await window.webContents.removeInsertedCSS?.(key);
    } catch (error) {
      this.logDriftCssResult(window, state, 'removal', { error });
      return;
    }
    this.logDriftCssResult(window, state, 'removal');
  }

  private async applyDriftToWindow(
    window: BrowserWindow,
    step: number,
    driftGeneration: number,
  ): Promise<void> {
    if (window.isDestroyed() || driftGeneration !== this.driftGeneration) return;
    if (typeof window.webContents.insertCSS !== 'function') return;
    let state = this.driftCss.get(window);
    if (!state) {
      state = { failures: new Set() };
      this.driftCss.set(window, state);
    }
    let nextKey: string;
    try {
      nextKey = await window.webContents.insertCSS(privacyScreenDriftCss(step));
    } catch (error) {
      if (driftGeneration === this.driftGeneration) {
        this.logDriftCssResult(window, state, 'insertion', { error });
      }
      return;
    }
    if (window.isDestroyed()) return;
    if (driftGeneration !== this.driftGeneration || this.driftCss.get(window) !== state) {
      void this.removeDriftCss(window, state, nextKey);
      return;
    }
    this.logDriftCssResult(window, state, 'insertion');
    const previousKey = state.key;
    state.key = nextKey;
    if (previousKey && previousKey !== nextKey) void this.removeDriftCss(window, state, previousKey);
  }

  private async advanceDrift(generation: number): Promise<void> {
    if (generation !== this.generation || !this.shown || this.disconnecting) return;
    const driftGeneration = this.driftGeneration;
    this.driftStep = (this.driftStep + 1) % PRIVACY_SCREEN_DRIFT_POSITIONS.length;
    const step = this.driftStep;
    await Promise.all(
      this.windows.map((window) => this.applyDriftToWindow(window, step, driftGeneration)),
    );
    if (
      generation === this.generation &&
      driftGeneration === this.driftGeneration &&
      this.shown &&
      !this.disconnecting
    ) {
      this.scheduleDrift(generation);
    }
  }

  wake(): void {
    const now = Date.now();
    if (!this.windows.length || this.confirming || now - this.wokenAt < WAKE_INTERVAL_MS) return;
    this.wokenAt = now;
    void this.replacePage(this.page).catch(() => {});
  }
  async replacePage(html: string): Promise<void> {
    this.page = html;
    const generation = this.generation;
    const driftGeneration = ++this.driftGeneration;
    this.driftStep = 0;
    this.clearDriftTimer();
    const url = pageUrl(html);
    const targets = this.windows.filter((window) => !window.isDestroyed());
    for (const window of targets) this.driftCss.delete(window);
    try {
      await Promise.all(targets.map((window) => window.loadURL(url)));
    } finally {
      if (
        generation === this.generation &&
        driftGeneration === this.driftGeneration &&
        this.shown &&
        !this.disconnecting
      ) {
        this.scheduleDrift(generation);
      }
    }
  }

  stop(): void {
    this.stopCount++;
    this.teardown();
  }

  private teardown(): void {
    this.generation++;
    this.inputGeneration++;
    this.windowGeneration++;
    this.driftGeneration++;
    this.driftStep = 0;
    this.clearDriftTimer();
    this.confirming = false;
    this.disconnecting = false;
    this.holdingInput = false;
    this.lowered = false;
    this.shown = false;
    this.rearmedAt = Number.NEGATIVE_INFINITY;
    this.monitor?.stop();
    this.monitor = null;
    const windows = this.windows;
    this.windows = [];
    for (const window of windows) if (!window.isDestroyed()) window.destroy();
    if (this.options.nonActivating) setAwayCoverActive(this, false);
    setLocalPrivacyScreenActive(this, false);
    this.excluded([]);
    if (windows.length && process.platform === 'darwin')
      scheduleMainAppPresenceRestore('privacy-screen-stopped');
  }
}
