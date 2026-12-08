import { app, type BrowserWindow, type Display, type WebContents } from 'electron';

import { createLogger } from '../logger';
import { createScreenshotPageWindow } from './pageWindow';

const log = createLogger('region-screenshot:overlays');

const SHELL_TIMEOUT_MS = 4000;
const CRASH_LIMIT = 3;
const CRASH_WINDOW_MS = 10 * 60_000;

export function showScreenshotOverlay(window: BrowserWindow): void {
  withoutScreenshotAnimation(() => window.showInactive());
}

export function hideScreenshotOverlay(window: BrowserWindow): void {
  withoutScreenshotAnimation(() => window.hide());
}

function withoutScreenshotAnimation(changeVisibility: () => void): void {
  const flag = 'wm-window-animations-disabled';
  if (process.platform !== 'win32' || app.commandLine.hasSwitch(flag)) {
    changeVisibility();
    return;
  }
  app.commandLine.appendSwitch(flag);
  try {
    changeVisibility();
  } finally {
    app.commandLine.removeSwitch(flag);
  }
}

export interface OverlayWindow {
  readonly window: BrowserWindow;
  readonly displayId: number;
  shellReady: boolean;
}

interface Entry extends OverlayWindow {
  waiters: Array<(ready: boolean) => void>;
}

export class OverlayPool {
  private readonly byDisplay = new Map<number, Entry>();
  private readonly byContents = new Map<number, Entry>();
  private readonly retiring = new Map<Entry, ReturnType<typeof setTimeout>>();
  private crashes: number[] = [];
  private disabled = false;
  private onGone: ((overlay: OverlayWindow) => void) | null = null;

  setGoneHandler(handler: (overlay: OverlayWindow) => void): void {
    this.onGone = handler;
  }

  get isDisabled(): boolean {
    return this.disabled;
  }

  forContents(contents: WebContents): OverlayWindow | null {
    const entry = this.byContents.get(contents.id);
    return entry && !entry.window.isDestroyed() ? entry : null;
  }

  reset(): void {
    for (const entry of [...this.byDisplay.values()]) this.destroy(entry);
  }

  ensure(display: Display): OverlayWindow | null {
    if (this.disabled) return null;
    const existing = this.byDisplay.get(display.id);
    if (existing && !existing.window.isDestroyed()) return existing;
    if (existing) this.forget(existing);
    try {
      return this.create(display);
    } catch (error) {
      log.warn('overlay creation failed', { error });
      this.recordCrash();
      return null;
    }
  }

  waitForShell(overlay: OverlayWindow): Promise<boolean> {
    if (overlay.shellReady) return Promise.resolve(true);
    const entry = overlay as Entry;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        entry.waiters = entry.waiters.filter((w) => w !== done);
        if (!entry.window.isDestroyed()) this.discard(entry);
        resolve(false);
      }, SHELL_TIMEOUT_MS);
      const done = (ready: boolean) => {
        clearTimeout(timer);
        resolve(ready);
      };
      entry.waiters.push(done);
    });
  }

  markShellReady(contents: WebContents, frame: Electron.WebFrameMain | null): void {
    const entry = this.byContents.get(contents.id);
    if (!entry || !frame || frame !== contents.mainFrame) return;
    entry.shellReady = true;
    for (const waiter of entry.waiters.splice(0)) waiter(true);
  }

  destroyAll(): void {
    this.disabled = true;
    this.reset();
    for (const [entry, timer] of this.retiring) {
      clearTimeout(timer);
      this.destroy(entry);
    }
    this.retiring.clear();
  }

  release(overlay: OverlayWindow): void {
    const { window } = overlay;
    if (window.isDestroyed()) return;
    window.setOpacity(0);
    hideScreenshotOverlay(window);
    window.setIgnoreMouseEvents(false);
  }

  retire(overlay: OverlayWindow): void {
    const entry = overlay as Entry;
    this.forget(entry);
    const { window } = entry;
    if (window.isDestroyed() || this.retiring.has(entry)) return;
    window.setOpacity(0);
    hideScreenshotOverlay(window);
    this.retiring.set(entry, setTimeout(() => {
      this.retiring.delete(entry);
      if (!window.isDestroyed()) window.destroy();
    }, 0));
  }

  discard(overlay: OverlayWindow): void {
    this.recordCrash();
    this.destroy(overlay as Entry);
  }

  private create(display: Display): OverlayWindow {
    const window = createScreenshotPageWindow({
      preload: 'regionScreenshotPreload.js',
      query: 'regionScreenshot',
      ...display.bounds,
      enableLargerThanScreen: true,
      acceptFirstMouse: true,
      resizable: false,
      movable: false,
      hasShadow: false,
      transparent: true,
      backgroundColor: '#00000000',
      ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
    });
    const entry: Entry = { window, displayId: display.id, shellReady: false, waiters: [] };
    this.byDisplay.set(display.id, entry);
    this.byContents.set(window.webContents.id, entry);
    window.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    window.setAlwaysOnTop(true, 'screen-saver', 1);
    if (process.platform === 'darwin') window.setHiddenInMissionControl(true);
    window.webContents.on('did-start-loading', () => {
      entry.shellReady = false;
      this.onGone?.(entry);
    });
    window.webContents.on('render-process-gone', (_event, details) => {
      if (window.isDestroyed()) return;
      log.warn('overlay renderer gone', { reason: details.reason });
      this.recordCrash();
      this.destroy(entry);
    });
    window.on('unresponsive', () => {
      log.warn('overlay became unresponsive; closing screenshot');
      this.recordCrash();
      this.destroy(entry);
    });
    window.webContents.on('did-fail-load', (_event, _code, _description, _url, isMainFrame) => {
      if (!isMainFrame || window.isDestroyed()) return;
      this.recordCrash();
      this.destroy(entry);
    });
    window.on('closed', () => {
      this.forget(entry);
      this.onGone?.(entry);
    });
    return entry;
  }

  private recordCrash(): void {
    const now = Date.now();
    this.crashes = [...this.crashes.filter((t) => now - t < CRASH_WINDOW_MS), now];
    if (this.crashes.length > CRASH_LIMIT) {
      log.warn('overlay keeps crashing; screenshots disabled until restart');
      this.disabled = true;
    }
  }

  private forget(entry: Entry): void {
    if (this.byDisplay.get(entry.displayId) === entry) this.byDisplay.delete(entry.displayId);
    for (const [id, value] of this.byContents) {
      if (value === entry) this.byContents.delete(id);
    }
    for (const waiter of entry.waiters.splice(0)) waiter(false);
  }

  private destroy(entry: Entry): void {
    this.forget(entry);
    if (!entry.window.isDestroyed()) entry.window.destroy();
  }
}
