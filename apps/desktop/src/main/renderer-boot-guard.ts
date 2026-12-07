export interface BootGuardTarget {
  isDestroyed(): boolean;
  reloadIgnoringCache(): void;
}

export interface RendererBootGuardOptions {
  timeoutMs?: number;
  maxReloads?: number;
  logError: (msg: string) => void;
  logInfo: (msg: string) => void;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RELOADS = 2;

export class RendererBootGuard {
  private alive = false;
  private disposed = false;
  private reloads = 0;
  private timer: unknown = null;

  private readonly timeoutMs: number;
  private readonly maxReloads: number;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (handle: unknown) => void;

  constructor(
    private readonly target: BootGuardTarget,
    private readonly opts: RendererBootGuardOptions,
  ) {
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxReloads = opts.maxReloads ?? DEFAULT_MAX_RELOADS;
    this.setTimeoutFn = opts.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn = opts.clearTimeoutFn ?? ((h) => clearTimeout(h as NodeJS.Timeout));
  }

  start(): void {
    if (this.alive || this.disposed || this.timer !== null) return;
    this.timer = this.setTimeoutFn(() => {
      this.timer = null;
      this.onTimeout();
    }, this.timeoutMs);
  }

  markAlive(): void {
    if (this.alive) return;
    this.alive = true;
    this.clearTimer();
    if (this.reloads > 0) {
      this.opts.logInfo(
        `renderer recovered after ${this.reloads} auto-reload(s) — boot guard disarmed`,
      );
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
  }

  private onTimeout(): void {
    if (this.alive || this.disposed || this.target.isDestroyed()) return;
    if (this.reloads < this.maxReloads) {
      this.reloads += 1;
      this.opts.logError(
        `renderer produced no activity within ${this.timeoutMs}ms after load — ` +
          `likely dead at module evaluation (stale Vite prebundle / dev server race). ` +
          `Auto-reloading (attempt ${this.reloads}/${this.maxReloads})`,
      );
      this.target.reloadIgnoringCache();
      this.start();
    } else {
      this.opts.logError(
        `renderer still dead after ${this.maxReloads} auto-reload(s) — giving up. ` +
          `Manual fix: quit dev, run "rm -rf apps/desktop/node_modules/.vite" then restart ` +
          `(pnpm restart:desktop:remote); check this log for renderer-console errors above.`,
      );
    }
  }
}
