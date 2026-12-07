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
  desiredDelta: number;
  contained: boolean;
  expanding: boolean;
}

/** Per-window, temporary geometry only; never changes the saved panel proportions. */
export class SidebarWindowExpansion {
  private readonly expanded = new WeakMap<BrowserWindow, ExpansionState>();

  // Remember the expansion delta per window so dragging the divider (which changes
  // the panel's saved preferredWidth) does not re-grow the window on the next open,
  // while user window resizes in either state remain intact.
  private readonly lastExpansionDelta = new WeakMap<BrowserWindow, number>();

  /** Read the unexpanded window geometry without mutating expansion state. */
  getStandaloneBounds(win: BrowserWindow, screenApi?: WorkAreaScreen): Rectangle {
    const state = this.expanded.get(win);
    if (!state) {
      return isNonNormalWindowState(win) ? (readNormalBounds(win) ?? win.getBounds()) : win.getBounds();
    }
    return state.expanding
      ? { ...state.before }
      : standaloneTarget(state, readStandaloneSourceBounds(win, state), readMinWidth(win), screenApi);
  }

  /**
   * Persist the standalone rectangle even while the combined window is open.
   * `getLiveBounds` stays the real window so Snap / work-area fill detection still
   * sees it; our own expansion (while applying or when live equals what we set)
   * reads as the baseline.
   */
  persistenceView(win: BrowserWindow, screenApi?: WorkAreaScreen) {
    const open = () => this.expanded.get(win);
    return {
      ...windowStateView(win, () => {
        const state = open();
        if (!state) return win.getBounds();
        return state.expanding
          ? { ...state.before }
          : standaloneTarget(state, readStandaloneSourceBounds(win, state), readMinWidth(win), screenApi);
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

  /**
   * A navigation-driven collapse hid the sidebar without changing the bounds.
   * Forget the expansion so the live rect becomes the standalone base again:
   * window-state persists it, and the next user open grows from it.
   */
  settle(win: BrowserWindow): void {
    // 只有真的收掉了一次「正在占宽的展开」才忘掉记住的增量。程序开→程序关之后右栏
    // 已经不在这次展开名下，这时 settle 只是把当前矩形当独立基线；把增量一起删掉，
    // 用户随后把那个被动面板拖宽（400→600）时，下次用户开栏就会按 600 长窗，而不是
    // 复用 400（审查 P2）。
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
        if (previous.desiredDelta > 0) this.lastExpansionDelta.set(win, previous.desiredDelta);
        // Only retract the width added when expanding; preserve user drags as well
        // as manual width/height resizes performed while the sidebar was open.
        win.setBounds(standaloneTarget(previous, bounds, readMinWidth(win), screenApi));
      }
      return win.getBounds().width - bounds.width;
    }
    if (previous) return 0;
    const room = Math.max(0, workArea.x + workArea.width - bounds.x - bounds.width);
    const desiredDelta = this.lastExpansionDelta.get(win) ?? Math.ceil(requested);
    const growth = Math.max(0, Math.min(desiredDelta, room));
    const target = growth > 0 ? { ...bounds, width: bounds.width + growth } : bounds;
    // Mark expanding across setBounds: native resize listeners can fire synchronously
    // (before or after bounds update, and even if the OS clamps the result) and read
    // persistenceView() before setBounds returns.
    const state: ExpansionState = {
      before: bounds,
      after: target,
      desiredDelta,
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

function readMinWidth(win: BrowserWindow): number {
  const min = typeof win.getMinimumSize === 'function' ? win.getMinimumSize()[0] : 1;
  return Number.isFinite(min) && min > 0 ? min : 1;
}

/**
 * The standalone rectangle to return to: preserve current height, drag offset,
 * and manual width edits made while open, retracting only the sidebar expansion
 * width (clamped so it never shrinks below the window minimum width).
 */
function standaloneTarget(
  state: ExpansionState,
  live: Rectangle,
  minWidth: number,
  screenApi?: WorkAreaScreen,
): Rectangle {
  const expandedBy = Math.max(0, state.after.width - state.before.width);
  const floorWidth = Math.min(live.width, minWidth);
  const target = {
    x: state.before.x + live.x - state.after.x,
    y: state.before.y + live.y - state.after.y,
    width: Math.max(floorWidth, live.width - expandedBy),
    height: live.height,
  };
  // Closing and saving must agree even after a drag, resize or display removal.
  // Preserve intentionally off-screen baselines; only repair formerly contained ones.
  const home = typeof screenApi?.getDisplayMatching === 'function'
    ? screenApi.getDisplayMatching(target).workArea
    : undefined;
  return screenApi && home && state.contained && !rectInsideWorkArea(target, home)
    ? placeOntoLiveDisplay(target, target, screenApi)
    : target;
}

/** Shared by native IPC and the main-window state keeper. */
export const sidebarWindowExpansion = new SidebarWindowExpansion();
