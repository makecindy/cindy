import type { BrowserWindow, Rectangle } from 'electron';
import {
  placeOntoLiveDisplay,
  rectInsideWorkArea,
  windowStateView,
  type WorkAreaScreen,
} from './mainWindowWorkAreaBounds';

interface ExpansionState {
  before: Rectangle;
  after: Rectangle;
  contained: boolean;
  expanding: boolean;
}

export class SidebarWindowExpansion {
  private readonly expanded = new WeakMap<BrowserWindow, ExpansionState>();

  private readonly lastExpandedWidth = new WeakMap<BrowserWindow, number>();

  getStandaloneBounds(win: BrowserWindow, screenApi?: WorkAreaScreen): Rectangle {
    const state = this.expanded.get(win);
    if (!state) {
      return isNonNormalWindowState(win) ? (readNormalBounds(win) ?? win.getBounds()) : win.getBounds();
    }
    return state.expanding
      ? { ...state.before }
      : standaloneTarget(state, readStandaloneSourceBounds(win, state), screenApi);
  }

  persistenceView(win: BrowserWindow, screenApi?: WorkAreaScreen) {
    const open = () => this.expanded.get(win);
    return {
      ...windowStateView(win, () => {
        const state = open();
        if (!state) return win.getBounds();
        return state.expanding
          ? { ...state.before }
          : standaloneTarget(state, readStandaloneSourceBounds(win, state), screenApi);
      }),
      getLiveBounds: () => {
        const live = win.getBounds();
        const state = open();
        const ours = state && (
          state.expanding ||
          (['x', 'y', 'width', 'height'] as const).every((k) => live[k] === state.after[k])
        );
        return ours ? { ...state.before } : live;
      },
    };
  }

  settle(win: BrowserWindow): void {
    const hadOwnedExpansion = this.expanded.delete(win);
    if (hadOwnedExpansion) this.lastExpansionDelta.delete(win);
  }

  update(win: BrowserWindow, requested: number, workArea: Rectangle, screenApi?: WorkAreaScreen): number {
    const previous = this.expanded.get(win);
    if (requested === 0) this.expanded.delete(win);
    if (win.isDestroyed() || win.isMaximized() || win.isFullScreen() || win.isSimpleFullScreen()) return 0;
    const bounds = win.getBounds();
    if (requested === 0) {
      if (previous) {
        if (
          bounds.width !== previous.after.width ||
          (!this.lastExpandedWidth.has(win) && previous.after.width > previous.before.width)
        ) {
          this.lastExpandedWidth.set(win, bounds.width);
        }
        win.setBounds(standaloneTarget(previous, bounds, screenApi));
      }
      return win.getBounds().width - bounds.width;
    }
    if (previous) return 0;
    const room = Math.max(0, workArea.x + workArea.width - bounds.x - bounds.width);
    const targetWidth = Math.max(
      bounds.width,
      this.lastExpandedWidth.get(win) ?? bounds.width + Math.ceil(requested),
    );
    const growth = Math.max(0, Math.min(Math.ceil(targetWidth - bounds.width), room));
    const target = growth > 0 ? { ...bounds, width: bounds.width + growth } : bounds;
    const state: ExpansionState = {
      before: bounds,
      after: target,
      contained: rectInsideWorkArea(bounds, workArea),
      expanding: growth > 0,
    };
    this.expanded.set(win, state);
    try {
      if (growth > 0) win.setBounds(target);
    } finally {
      state.expanding = false;
      state.after = win.getBounds();
    }
    return state.after.width - bounds.width;
  }
}

function isNonNormalWindowState(win: BrowserWindow): boolean {
  return (
    (typeof win.isMaximized === 'function' && win.isMaximized()) ||
    (typeof win.isFullScreen === 'function' && win.isFullScreen()) ||
    (typeof win.isSimpleFullScreen === 'function' && win.isSimpleFullScreen()) ||
    (typeof win.isMinimized === 'function' && win.isMinimized())
  );
}

function readNormalBounds(win: BrowserWindow): Rectangle | null {
  if (typeof win.getNormalBounds !== 'function') return null;
  const bounds = win.getNormalBounds();
  return bounds &&
    Number.isFinite(bounds.x) &&
    Number.isFinite(bounds.y) &&
    Number.isFinite(bounds.width) &&
    Number.isFinite(bounds.height) &&
    bounds.width > 0 &&
    bounds.height > 0
    ? bounds
    : null;
}

function readStandaloneSourceBounds(win: BrowserWindow, state: ExpansionState): Rectangle {
  return isNonNormalWindowState(win) ? (readNormalBounds(win) ?? state.after) : win.getBounds();
}

function standaloneTarget(
  state: ExpansionState,
  live: Rectangle,
  screenApi?: WorkAreaScreen,
): Rectangle {
  const target = {
    x: state.before.x + live.x - state.after.x,
    y: state.before.y + live.y - state.after.y,
    width: state.before.width,
    height: live.height,
  };
  const home = typeof screenApi?.getDisplayMatching === 'function'
    ? screenApi.getDisplayMatching(target).workArea
    : undefined;
  return screenApi && home && state.contained && !rectInsideWorkArea(target, home)
    ? placeOntoLiveDisplay(target, target, screenApi)
    : target;
}

export const sidebarWindowExpansion = new SidebarWindowExpansion();
