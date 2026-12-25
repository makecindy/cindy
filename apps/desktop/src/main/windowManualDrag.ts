interface Point {
  x: number;
  y: number;
}

export interface ScreenLike {
  getCursorScreenPoint(): Point;
  getDisplayNearestPoint(point: Point): { workArea: { x: number; y: number; width: number; height: number } };
}

export interface DragWindowLike {
  isDestroyed(): boolean;
  isMaximized(): boolean;
  isFullScreen(): boolean;
  getNativeWindowHandle?(): Buffer;
  getBounds(): { x: number; y: number; width: number; height: number };
  setBounds(bounds: { x: number; y: number; width: number; height: number }, animate?: boolean): void;
}

const FOLLOW_INTERVAL_MS = 16;

const MAX_DRAG_DURATION_MS = 30_000;

export class WindowManualDragController {
  private timer: ReturnType<typeof setInterval> | null = null;

  private activeWin: DragWindowLike | null = null;

  constructor(
    private readonly screen: ScreenLike,
    private readonly intervalMs: number = FOLLOW_INTERVAL_MS,
    private readonly maxDurationMs: number = MAX_DRAG_DURATION_MS,
    private readonly nativeFollower?: (win: DragWindowLike) => (() => boolean) | 'system' | null,
    private readonly onNativeStartError?: (error: unknown) => void,
  ) {}

  start(win: DragWindowLike): void {
    if (this.timer !== null && this.activeWin !== null && this.activeWin !== win) return;
    this.stop();
    if (win.isDestroyed() || win.isMaximized() || win.isFullScreen()) return;

    let followNative: (() => boolean) | 'system' | null | undefined;
    try {
      followNative = this.nativeFollower?.(win);
    } catch (error: unknown) {
      this.onNativeStartError?.(error);
    }
    if (followNative === 'system') return;
    const cursor = this.screen.getCursorScreenPoint();
    const { x: winX, y: winY, width, height } = win.getBounds();
    const offsetX = cursor.x - winX;
    const offsetY = cursor.y - winY;
    const startedAt = Date.now();
    let lastX = winX;
    let lastY = winY;

    this.activeWin = win;
    this.timer = setInterval(() => {
      if (win.isDestroyed() || Date.now() - startedAt > this.maxDurationMs) {
        this.stop();
        return;
      }
      if (followNative) {
        if (!followNative()) this.stop();
        return;
      }
      const point = this.screen.getCursorScreenPoint();
      const minY = this.screen.getDisplayNearestPoint(point).workArea.y;
      const x = point.x - offsetX;
      const y = Math.max(minY, point.y - offsetY);
      if (x === lastX && y === lastY) return;
      win.setBounds({ x, y, width, height }, false);
      lastX = x;
      lastY = y;
    }, this.intervalMs);
  }

  stop(requester?: DragWindowLike): void {
    if (requester !== undefined && this.activeWin !== null && requester !== this.activeWin) {
      return;
    }
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.activeWin = null;
  }

  isDragging(): boolean {
    return this.timer !== null;
  }
}
