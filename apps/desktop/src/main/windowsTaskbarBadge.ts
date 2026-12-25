import { screen, type BrowserWindow } from 'electron';
import { createLogger } from './logger';
import {
  createWindowsBadgeIcon,
  createWindowsBadgeRenderer,
  WINDOWS_BADGE_SCALE_FACTORS,
  type WindowsBadgeImages,
  type WindowsBadgeRenderer,
} from './windowsBadgeIcon';
import { forkWindowsBadgeRenderProcess } from './windowsBadgeRenderHost';
import { windowsBadgeLabel, WINDOWS_BADGE_MAX_SCALE_FACTOR } from './windowsBadgeRenderProtocol';
import { loadWindowsTaskbarNative, type WindowsTaskbarNative } from './windowsTaskbarNative';

const log = createLogger('windowsTaskbarBadge');
const states = new WeakMap<BrowserWindow, BadgeState>();
let renderer: WindowsBadgeRenderer | undefined;

interface BadgeState {
  count: number;
  description: string;
  native?: WindowsTaskbarNative;
  loading: boolean;
  failed: boolean;
  warned: boolean;
  rendering: boolean;
  renderFailedLabel?: string;
}

export function setWindowsTaskbarBadge(
  win: BrowserWindow,
  count: number,
  description: string,
): void {
  if (process.platform !== 'win32' || win.isDestroyed()) return;
  let state = states.get(win);
  if (!state) {
    state = {
      count,
      description,
      loading: false,
      failed: false,
      warned: false,
      rendering: false,
    };
    states.set(win, state);
    const current = state;
    const redraw = () => {
      if (!win.isDestroyed()) paint(win, current);
    };
    screen.on('display-added', redraw);
    screen.on('display-removed', redraw);
    screen.on('display-metrics-changed', redraw);
    win.on('show', redraw);
    win.once('closed', () => {
      screen.removeListener('display-added', redraw);
      screen.removeListener('display-removed', redraw);
      screen.removeListener('display-metrics-changed', redraw);
      states.delete(win);
    });
  }
  if (windowsBadgeLabel(count) !== windowsBadgeLabel(state.count)) {
    state.renderFailedLabel = undefined;
  }
  state.count = count;
  state.description = description;
  paint(win, state);
}

function badgeRenderer(): WindowsBadgeRenderer {
  return (renderer ??= createWindowsBadgeRenderer({ fork: forkWindowsBadgeRenderProcess }));
}

function shellScaleFactor(): number {
  return Math.min(
    WINDOWS_BADGE_MAX_SCALE_FACTOR,
    Math.max(
      1,
      ...screen
        .getAllDisplays()
        .map((d) => d.scaleFactor)
        .filter(Number.isFinite),
    ),
  );
}

function warnOnce(state: BadgeState, error: unknown): void {
  if (state.warned) return;
  state.warned = true;
  log.warn('Native taskbar badge unavailable; using Electron overlay:', error);
}

function paint(win: BrowserWindow, state: BadgeState): void {
  if (state.count <= 0) {
    show(win, state, null, 1);
    return;
  }
  const shellScale = shellScaleFactor();
  const scaleFactors = [...WINDOWS_BADGE_SCALE_FACTORS, shellScale];
  const label = windowsBadgeLabel(state.count);
  const images = badgeRenderer().cached(state.count, scaleFactors);
  if (images) {
    show(win, state, images, shellScale);
    return;
  }
  if (state.renderFailedLabel === label) {
    show(win, state, null, shellScale);
    return;
  }
  if (state.rendering) return;
  state.rendering = true;
  void badgeRenderer()
    .render(state.count, scaleFactors)
    .then(
      () => {
        state.renderFailedLabel = undefined;
      },
      (error: unknown) => {
        state.renderFailedLabel = label;
        log.warn('Taskbar badge image could not be drawn; clearing the overlay:', error);
      },
    )
    .finally(() => {
      state.rendering = false;
      if (!win.isDestroyed()) paint(win, state);
    });
}

function show(
  win: BrowserWindow,
  state: BadgeState,
  images: WindowsBadgeImages | null,
  shellScale: number,
): void {
  if (state.native) {
    try {
      state.native.setOverlayIcon(
        win.getNativeWindowHandle(),
        images?.get(shellScale) ?? null,
        state.description,
      );
      return;
    } catch (error) {
      warnOnce(state, error);
    }
  }
  try {
    win.setOverlayIcon(images ? createWindowsBadgeIcon(images) : null, state.description);
  } catch (error) {
    warnOnce(state, error);
  }
  if (state.native || state.loading || state.failed || !images) return;
  state.loading = true;
  void loadWindowsTaskbarNative()
    .then((native) => {
      if (win.isDestroyed()) return;
      const message = native.taskbarButtonCreatedMessage();
      if (message) {
        win.hookWindowMessage(message, () => {
          setImmediate(() => {
            if (!win.isDestroyed()) paint(win, state);
          });
        });
      }
      state.native = native;
      paint(win, state);
    })
    .catch((error: unknown) => {
      state.failed = true;
      warnOnce(state, error);
    })
    .finally(() => {
      state.loading = false;
    });
}
