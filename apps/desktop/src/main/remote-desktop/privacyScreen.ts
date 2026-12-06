import { app, BrowserWindow, dialog, screen, session } from 'electron';
import { release } from 'node:os';
import { createLogger } from '../logger';
import { t } from '../i18n.desktop';
import { privacyScreenHtml } from './privacyScreenHtml';
import { watchPrivacyInput, type PrivacyInputMonitor } from './privacyInput';
import { loadWindowsTaskbarNative } from '../windowsTaskbarNative';
import { scheduleMainAppPresenceRestore } from '../appPresence';
import { configureMacPrivacyMask } from '../macosDesktopBlur';
import { setLocalPrivacyScreenActive } from './privacyScreenPresence';

/** Below 1 so windows behind stay "visible" to macOS; high enough to hide them from people. */
const AWAY_MASK_OPACITY = 0.99;

export type PrivacyInputWatcher = (
  localInput: () => void,
  /**
   * The input guard ended on its own. `recoverable`: it went away without acting (no lock,
   * no lock attempt), so the masks may start a fresh guard instead of ending.
   */
  failed: (recoverable?: boolean) => void,
  /** Physical pointer movement: brings the dimmed notice back to full brightness. */
  pointer: () => void,
  /** Native window IDs of the privacy masks (kept above popups on Linux X11). */
  maskWindowIds?: readonly number[],
) => Promise<PrivacyInputMonitor>;

/** Reloading the page restarts its full-brightness period; at most this often. */
const WAKE_INTERVAL_MS = 8_000;
/** A guard that goes away again this soon after being restarted is not restarted again. */
export const PRIVACY_REARM_INTERVAL_MS = 30_000;

const log = createLogger('remote-desktop:privacy');

const pageUrl = (html: string) => `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

/** An opaque DirectComposition window suppresses input redirection to the
 * XAML taskbar on Windows build 26300 (#13046). */
const windowsTaskbarWorkaround = () => process.platform === 'win32' && release() === '10.0.26300';

type WindowsShell = Awaited<ReturnType<typeof loadWindowsTaskbarNative>>;

/** Ephemeral physical-screen masks, not reusable tool windows.
 * No preload or persistent state. Destroy on
 * every lease end; native physical input opens the local disconnect confirmation.
 * Only that confirmation's 「断开连接」 is a local exit. Everything else that goes wrong is
 * repaired first: a new display is covered too, a lost mask is replaced and an input guard
 * that went away is restarted; only what cannot be repaired ends the masks (`lost`).
 */
export class PrivacyScreen {
  private windows: BrowserWindow[] = [];
  /** The display each mask covers. */
  private readonly maskDisplays = new WeakMap<BrowserWindow, number>();
  /** Masks this class removed itself; their close is not a failure. */
  private readonly retired = new WeakSet<BrowserWindow>();
  private generation = 0;
  private inputGeneration = 0;
  private windowGeneration = 0;
  private partitionConfigured = false;
  private confirming = false;
  private disconnecting = false;
  private holdingInput = false;
  /** Below the system's verification prompt while it is open (lowerForSystemPrompt). */
  private lowered = false;
  /** Every display was covered and the input guard was watching (set() finished). */
  private shown = false;
  private preparing: Promise<void> | null = null;
  /** Mask additions and repairs run one at a time. */
  private covering: Promise<unknown> = Promise.resolve();
  private rearmedAt = Number.NEGATIVE_INFINITY;
  private monitor: PrivacyInputMonitor | null = null;
  /** The page currently shown, reloaded to wake its notice. */
  private page = '';
  private wokenAt = Number.NEGATIVE_INFINITY;
  get active(): boolean {
    return this.windows.length > 0;
  }
  constructor(
    private readonly excluded: (ids: number[]) => void,
    /**
     * Someone here chose 「断开连接」 (or the away guard's helper ended with its lock).
     * Returns false to keep the masks up (the away guard could not lock).
     */
    private readonly stopped: () => void | false | Promise<void | false>,
    private readonly suspendInput: () => Promise<() => Promise<void>>,
    private readonly watchInput: PrivacyInputWatcher = (
      localInput,
      failed,
      pointer,
      maskWindowIds,
    ) =>
      // The session helper only ever stops on its own because it failed.
      watchPrivacyInput(localInput, () => failed(true), undefined, pointer, maskWindowIds),
    private readonly options: {
      /** Page shown on the masks; the away guard uses its own black cover. */
      html?: () => string;
      /**
       * macOS non-activating panels that join full-screen Spaces without Electron's
       * dock hide. The away guard needs this: the owner keeps using Cindy afterwards,
       * and the dock hide left the whole app as a background-only process. Remote
       * desktop keeps its dialog-capable windows and only restores Dock presence.
       */
      nonActivating?: boolean;
      /** Local click recovery when the native input watcher cannot be restarted. */
      heldInput?: () => void;
      /**
       * The masks could not be kept whole or their guard could not restart, and nobody here
       * chose to leave (remote desktop hands its session over to exit protection). Without
       * it, this ends like `stopped`.
       */
      failed?: () => void | Promise<void>;
    } = {},
  ) {}
  private async disconnect(
    generation: number,
    end: () => void | false | Promise<void | false> = this.stopped,
  ): Promise<void> {
    if (generation !== this.generation || this.disconnecting) return;
    this.disconnecting = true;
    // Invalidate callbacks immediately, but retain masks and capture exclusions
    // until the controller has finished locking and ended the viewing lease.
    const ending = ++this.generation;
    this.inputGeneration++;
    let keep = false;
    try {
      // The confirming hook rejects injected input, including our lock shortcut.
      // Keep the masks, but wait for hook teardown before asking the OS to lock.
      await this.monitor?.stop();
      this.monitor = null;
      if (ending !== this.generation) return;
      keep = (await end()) === false;
    } catch {
      log.warn('privacy disconnect failed');
    } finally {
      if (ending === this.generation) {
        this.disconnecting = false;
        if (!keep) this.stop();
      }
    }
  }
  /** Nobody here chose to leave, but the masks or their guard cannot carry on. */
  private lost(generation: number): Promise<void> {
    return this.disconnect(generation, this.options.failed ?? this.stopped);
  }
  private async confirmExit(window: BrowserWindow, generation: number): Promise<void> {
    if (this.confirming || generation !== this.generation || window.isDestroyed()) return;
    this.confirming = true;
    let resumeInput: (() => Promise<void>) | undefined;
    const dialogAbort = new AbortController();
    const cancelDialog = () => dialogAbort.abort();
    try {
      // No local dialog exists while the old input helper drains/releases.
      // Then the native hook blocks even late injected events before focus moves.
      resumeInput = await this.suspendInput();
      if (generation !== this.generation || !this.monitor) return;
      await this.monitor.confirm();
      if (generation !== this.generation || window.isDestroyed()) return;
      window.setFocusable(true);
      window.setIgnoreMouseEvents(false);
      app.focus({ steal: true });
      window.focus();
      window.once('closed', cancelDialog);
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
      // Only this choice, made by someone at this computer, is a local exit.
      if (response === 1 && generation === this.generation && !dialogAbort.signal.aborted) {
        resumeInput = undefined;
        await this.disconnect(generation);
      }
    } catch (error) {
      log.warn('privacy exit confirmation failed', error);
      // Nobody chose to leave: end like any other failure, never as a local exit.
      if (generation === this.generation) {
        resumeInput = undefined;
        await this.lost(generation);
      }
    } finally {
      if (!window.isDestroyed()) window.removeListener('closed', cancelDialog);
      if (generation === this.generation) {
        try {
          if (!window.isDestroyed()) {
            window.setIgnoreMouseEvents(true);
            window.setFocusable(false);
            configureMacPrivacyMask(window, false);
          }
          // Restore input while the native fence is still up. Only then re-arm
          // local exit; a fresh physical click cannot be lost during resume.
          await resumeInput?.();
          resumeInput = undefined;
          if (generation === this.generation) {
            this.confirming = false;
            await this.monitor?.resume();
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
    if (this.windows.length || this.shown) return;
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
    const html =
      this.options.html?.() ?? privacyScreenHtml(t('privacyExit.status'), t('privacyExit.hint'));
    this.page = html;
    const taskbar = windowsTaskbarWorkaround();
    try {
      for (const display of screen.getAllDisplays())
        await this.createMask(display, html, windowGeneration, taskbar, (window) => {
          created.push(window);
          if (generation === this.generation) this.windows.push(window);
        });
      // Register the first mask synchronously so display changes during preparation
      // invalidate the lease, including while the Windows shell bridge loads.
      const windowsShell = process.platform === 'win32' ? await loadWindowsTaskbarNative() : null;
      if (!current() || generation !== this.generation) throw new Error('DESKTOP_LEASE_EXPIRED');
      const ids = this.windows.map((window) => Number(window.getMediaSourceId().split(':')[1]));
      if (!ids.length || ids.some((id) => !Number.isSafeInteger(id) || id <= 0))
        throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      this.excluded(ids);
      const { monitor } = await this.watch(generation, ids);
      if (!current() || generation !== this.generation) {
        monitor.stop();
        throw new Error('DESKTOP_LEASE_EXPIRED');
      }
      this.monitor = monitor;
      setLocalPrivacyScreenActive(this, true);
      for (const window of this.windows) this.showMask(window, windowsShell, taskbar);
      this.shown = true;
    } catch (error) {
      if (generation === this.generation) this.stop();
      else {
        for (const window of created) this.retire(window);
      }
      throw error;
    }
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
  /** Builds one passive, hidden mask for `display`; `register` sees it before its page loads. */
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
      // A frameless macOS window still gets the platform's rounded mask by
      // default. Disable it so the physical display corners cannot reveal
      // the captured desktop underneath.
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
      // Functional blackout pixels, independent of the application's theme.
      backgroundColor: '#000000',
      // Away masks are very slightly translucent: a fully opaque full-screen window
      // makes macOS report every window behind it as occluded, and Chromium/Electron
      // apps then stop drawing, so Agents behind the cover read a frozen screen
      // (2026-11-06: a click behind the mask changed the page, its pixels did not).
      // A transparent window whose page is opaque is still treated as occluding.
      ...(nonActivating ? { type: 'panel' } : {}),
      // Every macOS and Linux X11 privacy screen: an opaque full-screen cover can
      // mark Chromium/Electron windows behind as occluded so remote viewers read frozen frames.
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
    register(window);
    // Each mask follows its physical display, including non-captured screens.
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
    window.setMenuBarVisibility(false);
    await window.loadURL(pageUrl(html));
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    window.webContents.on('before-mouse-event', (_event, input) => {
      if (windowGeneration === this.windowGeneration && this.holdingInput &&
          !this.monitor && input.type === 'mouseDown') this.options.heldInput?.();
    });
    window.setContentProtection(true);
    // Remote system injection must reach the app behind this passive mask.
    // Physical input is identified and consumed by the native hook instead.
    // A mask added while clicks are held catches them like the others.
    window.setIgnoreMouseEvents(!this.holdingInput);
    window.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      ...(nonActivating ? { skipTransformProcessType: true } : {}),
    });
    // A mask added or replaced while the verification prompt is open stays below it too.
    window.setAlwaysOnTop(true, this.lowered ? 'pop-up-menu' : 'screen-saver', 1);
    configureMacPrivacyMask(window, this.lowered);
    window.webContents.on('render-process-gone', () => {
      this.maskFailed(window, windowGeneration, true);
    });
    return window;
  }
  /** Shows a prepared mask on its display; throws when it cannot be kept out of capture. */
  private showMask(window: BrowserWindow, windowsShell: WindowsShell | null, taskbar: boolean): void {
    const target = screen
      .getAllDisplays()
      .find((display) => display.id === this.maskDisplays.get(window))?.bounds;
    if (!target) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    window.showInactive();
    window.setBounds(target, false);
    configureMacPrivacyMask(window, this.lowered);
    // Initialize the layered HWND's opacity explicitly so it paints the
    // full-strength curtain even though the composition surface supports alpha.
    if (taskbar) window.setOpacity(1);
    // Chromium can apply its screenshot policy when showing the HWND. Set
    // and read back the exact exclusion policy on the final visible window.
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
  /** Removes a mask on purpose; its close is not reported as a failure. */
  private retire(window: BrowserWindow): void {
    this.retired.add(window);
    this.windows = this.windows.filter((candidate) => candidate !== window);
    if (!window.isDestroyed()) window.destroy();
  }
  /** Runs mask additions and repairs one at a time, after the masks first went up. */
  private serialize(task: () => Promise<void>): Promise<void> {
    const run = this.covering.then(async () => {
      await this.preparing?.catch(() => {});
      await task();
    });
    this.covering = run.catch(() => {});
    return run;
  }
  /**
   * Covers every display that has no mask yet (one was added, or a mask was replaced) with
   * the page currently shown. Rejects when they cannot all be covered; the caller then ends
   * the cover the safe way. Nothing to do while no masks are up.
   */
  extend(): Promise<void> {
    const generation = this.generation;
    return this.serialize(() => this.coverMissing(generation));
  }
  /** `replacing`: a broken mask that keeps covering its display until its replacement is up. */
  private async coverMissing(generation: number, replacing?: BrowserWindow): Promise<void> {
    if (generation !== this.generation || !this.shown || this.disconnecting) return;
    const covered = new Set(
      this.windows
        .filter((window) => window !== replacing && !window.isDestroyed())
        .map((window) => this.maskDisplays.get(window)),
    );
    const missing = screen.getAllDisplays().filter((display) => !covered.has(display.id));
    if (!missing.length) {
      // Its display went away with it.
      if (replacing) {
        this.retire(replacing);
        this.excluded(this.maskWindowIds());
      }
      return;
    }
    // The X11 input helper is handed every mask when it starts, to keep them above popups.
    if (process.platform === 'linux') throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
    const windowGeneration = this.windowGeneration;
    const taskbar = windowsTaskbarWorkaround();
    const created: BrowserWindow[] = [];
    try {
      for (const display of missing)
        await this.createMask(display, this.page, windowGeneration, taskbar, (window) =>
          created.push(window),
        );
      const windowsShell = process.platform === 'win32' ? await loadWindowsTaskbarNative() : null;
      if (generation !== this.generation || windowGeneration !== this.windowGeneration)
        throw new Error('DESKTOP_LEASE_EXPIRED');
      const ids = created.map((window) => Number(window.getMediaSourceId().split(':')[1]));
      if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0))
        throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      this.windows.push(...created);
      // Out of remote capture before it appears, like the first masks.
      this.excluded(this.maskWindowIds());
      for (const window of created) this.showMask(window, windowsShell, taskbar);
      if (replacing) {
        this.retire(replacing);
        this.excluded(this.maskWindowIds());
      }
      log.info('masks added', { count: created.length });
    } catch (error) {
      for (const window of created) this.retire(window);
      if (generation === this.generation && this.windows.length) this.excluded(this.maskWindowIds());
      throw error;
    }
  }
  /**
   * A mask closed or its page died on its own: reload or replace it. Only a mask that
   * cannot be restored ends the masks (`lost`), never as a local exit. A mask whose page
   * died still covers its display (black) until then.
   */
  private maskFailed(window: BrowserWindow, windowGeneration: number, crashed: boolean): void {
    if (windowGeneration !== this.windowGeneration || this.retired.has(window)) return;
    const generation = this.generation;
    void this.serialize(async () => {
      if (generation !== this.generation || this.retired.has(window)) return;
      if (!this.shown) throw new Error('DESKTOP_PRIVACY_UNAVAILABLE');
      if (crashed && !window.isDestroyed()) {
        try {
          await window.loadURL(pageUrl(this.page));
          log.warn('privacy mask page restarted');
          return;
        } catch {
          // Replace the whole window below.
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
  /**
   * Starts an input guard over the masks. `current` turns false once anything newer took
   * over input (another start, a release, the end of the masks): such a guard is stopped.
   */
  private async watch(
    generation: number,
    maskWindowIds: readonly number[],
  ): Promise<{ monitor: PrivacyInputMonitor; current: () => boolean }> {
    const inputGeneration = ++this.inputGeneration;
    const current = () => generation === this.generation && inputGeneration === this.inputGeneration;
    const monitor = await this.watchInput(
      () => {
        if (!current()) return;
        const window = this.windows.find((candidate) => !candidate.isDestroyed());
        if (window) void this.confirmExit(window, generation);
        // A mask is being replaced: let the next touch ask again.
        else void this.monitor?.resume().catch(() => {});
      },
      (recoverable) => {
        if (!current()) return;
        if (recoverable) void this.rearm(generation);
        else void this.disconnect(generation);
      },
      () => {
        if (current()) this.wake();
      },
      maskWindowIds,
    );
    return { monitor, current };
  }
  /**
   * The input guard went away without acting: start a fresh one over the same masks. One
   * that goes away again soon, or while the exit confirmation is open, ends the masks.
   */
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
      // Released for the system's verification, ended or restarted meanwhile.
      if (!current() || this.disconnecting || this.monitor) {
        void Promise.resolve(monitor.stop()).catch(() => {});
        return;
      }
      this.monitor = monitor;
      log.warn('privacy input guard restarted');
    } catch (error) {
      log.warn('privacy input guard could not restart', error);
      if (generation === this.generation) await this.lost(generation);
    }
  }

  /**
   * The lock could not be confirmed and the masks stay (docs/product-rules/privacy-screen.md):
   * clicks land on the masks instead of passing through to apps nobody can see.
   */
  holdInput(): void {
    this.holdingInput = true;
    for (const window of this.windows) if (!window.isDestroyed()) window.setIgnoreMouseEvents(false);
  }

  /**
   * Stop watching physical input while keeping the masks, e.g. so the system's
   * verification prompt can receive the owner's typing. Not a failure: the helper's end
   * is detached from this cover first.
   */
  async releaseInput(): Promise<void> {
    // Also cancels a guard still starting after a failure: it must not take the typing.
    this.inputGeneration++;
    const monitor = this.monitor;
    if (!monitor) return;
    this.monitor = null;
    await monitor.stop();
  }

  /** Watch physical input again on the masks still up, so the next touch retries the lock. */
  async rearmInput(): Promise<void> {
    if (!this.windows.length || this.monitor) return;
    const { monitor, current } = await this.watch(this.generation, this.maskWindowIds());
    if (!current() || !this.windows.length || this.monitor) {
      void Promise.resolve(monitor.stop()).catch(() => {});
      return;
    }
    this.monitor = monitor;
  }

  /**
   * Let the system's owner-verification prompt show above the masks while it is open.
   * The pop-up-menu level stays above the Dock and menu bar (the floating level showed
   * the Dock during verification) and below the prompt (macOS 27.3, 2026-11-15).
   */
  lowerForSystemPrompt(lowered: boolean): void {
    this.lowered = lowered;
    for (const window of this.windows)
      if (!window.isDestroyed()) {
        window.setAlwaysOnTop(true, lowered ? 'pop-up-menu' : 'screen-saver', 1);
        configureMacPrivacyMask(window, lowered);
      }
  }

  /** Native handle Windows anchors its verification prompt to. */
  nativeWindowHandle(): Buffer | undefined {
    const window = this.windows.find((candidate) => !candidate.isDestroyed());
    return window?.getNativeWindowHandle();
  }

  /**
   * Someone moved the pointer: reload the page so its notice is at full brightness again
   * (it dims after ten seconds; docs/product-rules/privacy-screen.md). Never locks.
   */
  wake(): void {
    const now = Date.now();
    if (!this.windows.length || this.confirming || now - this.wokenAt < WAKE_INTERVAL_MS) return;
    this.wokenAt = now;
    void this.replacePage(this.page).catch(() => {});
  }
  /** Swaps the page on every mask, keeping the masks in place. */
  async replacePage(html: string): Promise<void> {
    this.page = html;
    const url = pageUrl(html);
    await Promise.all(
      this.windows.filter((window) => !window.isDestroyed()).map((window) => window.loadURL(url)),
    );
  }

  stop(): void {
    this.generation++;
    this.inputGeneration++;
    this.windowGeneration++;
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
    setLocalPrivacyScreenActive(this, false);
    this.excluded([]);
    // visibleOnFullScreen hides the Dock tile and never brings it back by itself.
    if (windows.length && process.platform === 'darwin')
      scheduleMainAppPresenceRestore('privacy-screen-stopped');
  }
}
