import { screen, type BrowserWindow, type Rectangle } from 'electron';
import {
  FLOATING_VIEWER_BAR_HEIGHT,
  type FloatingViewerCommand,
} from '../../shared/remoteDesktopViewer.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const GAP = 12;
const MIN_WIDTH = 320;
const MIN_HEIGHT = 216;

function inside(bounds: Rectangle, area: Rectangle): Rectangle {
  const width = Math.min(area.width, bounds.width);
  const height = Math.min(area.height, bounds.height);
  return {
    width,
    height,
    x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height)),
  };
}

function initialBounds(area: Rectangle, aspect: number): Rectangle {
  const width = Math.max(
    MIN_WIDTH,
    Math.min(400, Math.round(area.width / 3), Math.round(area.height * 0.6 * aspect)),
  );
  const height = Math.max(
    MIN_HEIGHT,
    Math.min(
      Math.round(area.height * 0.7),
      Math.round(width / aspect) + FLOATING_VIEWER_BAR_HEIGHT,
    ),
  );
  return inside(
    { width, height, x: area.x + area.width - width - GAP, y: area.y + area.height - height - GAP },
    area,
  );
}

export class FloatingViewer {
  private original: {
    bounds: Rectangle;
    minimum: number[];
    maximized: boolean;
    fullscreen: boolean;
    positioned: boolean;
  } | null = null;
  private lastBounds: Rectangle | null = null;
  private snapTimer: ReturnType<typeof setTimeout> | null = null;
  private cancelTransition: (() => void) | null = null;

  constructor(private readonly win: BrowserWindow) {}

  get active(): boolean {
    return this.original !== null;
  }

  async command(command: FloatingViewerCommand, check: () => void): Promise<void> {
    const win = this.win;
    if (command?.kind === 'leave') {
      this.restore(true);
      return;
    }
    if (command?.kind === 'enter') {
      if (this.active || !Number.isFinite(command.aspect) || command.aspect <= 0)
        throwIpcError('INVALID_PARAMS', 'Invalid floating viewer');
      this.original = {
        bounds: win.getNormalBounds(),
        minimum: win.getMinimumSize(),
        maximized: win.isMaximized(),
        fullscreen: win.isFullScreen(),
        positioned: false,
      };
      const original = this.original;
      try {
        if (original.fullscreen)
          await this.transition('leave-full-screen', () => win.setFullScreen(false));
        check();
        if (this.original !== original) return;
        if (win.isMaximized()) await this.transition('unmaximize', () => win.unmaximize());
        check();
        if (this.original !== original) return;
        const area = screen.getDisplayMatching(this.lastBounds ?? original.bounds).workArea;
        const bounds = this.lastBounds
          ? inside(this.lastBounds, area)
          : initialBounds(area, command.aspect);
        win.setMinimumSize(MIN_WIDTH, MIN_HEIGHT);
        if (process.platform === 'darwin') win.setWindowButtonVisibility(false);
        win.setFullScreenable(false);
        win.setMaximizable(false);
        win.setAlwaysOnTop(true, 'floating');
        win.setBounds(bounds);
        original.positioned = true;
        win.on('move', this.scheduleSnap);
      } catch (error) {
        if (this.original === original) this.restore(true);
        throw error;
      }
      return;
    }
    if (!this.active || process.platform === 'linux')
      throwIpcError('INVALID_PARAMS', 'Floating viewer unavailable');
    if (
      command?.kind === 'opacity' &&
      Number.isInteger(command.percent) &&
      command.percent >= 30 &&
      command.percent <= 100
    ) {
      win.setOpacity(command.percent / 100);
    } else if (command?.kind === 'ignoreMouse' && typeof command.enabled === 'boolean') {
      if (command.enabled) win.setIgnoreMouseEvents(true, { forward: true });
      else win.setIgnoreMouseEvents(false);
    } else {
      throwIpcError('INVALID_PARAMS', 'Invalid floating viewer command');
    }
  }

  private transition(event: 'leave-full-screen' | 'unmaximize', start: () => void): Promise<void> {
    return new Promise((resolve, reject) => {
      const clear = () => {
        clearTimeout(timer);
        if (event === 'unmaximize') this.win.removeListener('unmaximize', done);
        else this.win.removeListener('leave-full-screen', done);
        this.cancelTransition = null;
      };
      const done = () => {
        clear();
        resolve();
      };
      const cancel = () => {
        clear();
        reject(new Error('DESKTOP_VIEWER_TRANSITION_STOPPED'));
      };
      const timer = setTimeout(cancel, 3000);
      this.cancelTransition = cancel;
      if (event === 'unmaximize') this.win.once('unmaximize', done);
      else this.win.once('leave-full-screen', done);
      try {
        start();
      } catch {
        cancel();
      }
    });
  }

  private scheduleSnap = () => {
    if (this.snapTimer) clearTimeout(this.snapTimer);
    this.snapTimer = setTimeout(() => {
      this.snapTimer = null;
      if (!this.active || this.win.isDestroyed()) return;
      const bounds = this.win.getBounds();
      const area = screen.getDisplayMatching(bounds).workArea;
      const snap = (value: number, min: number, max: number) =>
        Math.abs(value - min) < GAP ? min : Math.abs(value - max) < GAP ? max : value;
      const x = snap(bounds.x, area.x, area.x + area.width - bounds.width);
      const y = snap(bounds.y, area.y, area.y + area.height - bounds.height);
      if (x !== bounds.x || y !== bounds.y) this.win.setPosition(x, y);
    }, 160);
  };

  restore(resume: boolean): void {
    const original = this.original;
    this.original = null;
    this.cancelTransition?.();
    if (this.snapTimer) clearTimeout(this.snapTimer);
    this.snapTimer = null;
    const win = this.win;
    if (!resume) this.lastBounds = null;
    if (!original || win.isDestroyed()) return;
    win.removeListener('move', this.scheduleSnap);
    if (resume && original.positioned) this.lastBounds = win.getBounds();
    if (process.platform !== 'linux') {
      win.setIgnoreMouseEvents(false);
      win.setOpacity(1);
    }
    win.setAlwaysOnTop(false);
    win.setMaximizable(true);
    win.setFullScreenable(true);
    if (process.platform === 'darwin') win.setWindowButtonVisibility(true);
    win.setMinimumSize(original.minimum[0], original.minimum[1]);
    win.setBounds(inside(original.bounds, screen.getDisplayMatching(original.bounds).workArea));
    if (resume && original.maximized) win.maximize();
    if (resume && original.fullscreen) win.setFullScreen(true);
  }
}
