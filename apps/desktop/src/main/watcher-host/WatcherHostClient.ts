import type {
  WatchedFsEvent,
  WatcherHostMessage,
  WatcherHostRequest,
} from './protocol';

export interface WatcherHostChildLike {
  postMessage(msg: unknown): void;
  on(event: 'message', cb: (msg: unknown) => void): void;
  on(event: 'exit', cb: (code: number) => void): void;
  kill(): boolean;
}

export interface WatcherHostLoggerLike {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export interface WatcherHostClientDeps {
  fork: () => WatcherHostChildLike;
  log: WatcherHostLoggerLike;
}

export interface WatcherHostSubscription {
  unsubscribe(): Promise<void>;
}

export type WatcherHostEventsHandler = (events: WatchedFsEvent[]) => void;
export type WatcherHostErrorHandler = (message: string) => void;
export type WatcherHostResyncHandler = () => void;

interface ActiveSub {
  subId: number;
  dir: string;
  ignore: string[];
  onEvents: WatcherHostEventsHandler;
  onError?: WatcherHostErrorHandler;
  onResync?: WatcherHostResyncHandler;
}

interface PendingRpc {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const RPC_TIMEOUT_MS = 15_000;
const MAX_CONSECUTIVE_CRASHES = 5;
const STABLE_RESET_MS = 60_000;
const RESTART_BACKOFF_BASE_MS = 500;
const RESTART_BACKOFF_MAX_MS = 10_000;

export class WatcherHostClient {
  private readonly deps: WatcherHostClientDeps;
  private child: WatcherHostChildLike | null = null;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly subs = new Map<number, ActiveSub>();
  private nextRpcId = 1;
  private nextSubId = 1;
  private consecutiveCrashes = 0;
  private degraded = false;
  private disposed = false;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly restartBackoffWaiters = new Set<() => void>();

  constructor(deps: WatcherHostClientDeps) {
    this.deps = deps;
  }

  async subscribe(
    dir: string,
    ignore: string[],
    onEvents: WatcherHostEventsHandler,
    onError?: WatcherHostErrorHandler,
    onResync?: WatcherHostResyncHandler,
  ): Promise<WatcherHostSubscription> {
    if (this.degraded || this.disposed) {
      return { unsubscribe: async () => undefined };
    }
    const backoff = this.waitForRestartBackoff();
    if (backoff) await backoff;
    if (this.degraded || this.disposed) {
      return { unsubscribe: async () => undefined };
    }
    const subId = this.nextSubId++;
    await this.rpc({ id: 0, op: 'subscribe', subId, dir, ignore });
    if (this.disposed || this.degraded) {
      return { unsubscribe: async () => undefined };
    }
    this.subs.set(subId, { subId, dir, ignore, onEvents, onError, onResync });
    return { unsubscribe: () => this.unsubscribeById(subId) };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearRestartTimer();
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
    this.rejectAllPending(new Error('watcher host client disposed'));
    this.subs.clear();
    try {
      this.child?.kill();
    } catch {
    }
    this.child = null;
  }

  get activeSubscriptionCount(): number {
    return this.subs.size;
  }

  get isDegraded(): boolean {
    return this.degraded;
  }

  private async unsubscribeById(subId: number): Promise<void> {
    if (!this.subs.delete(subId)) return;
    if (!this.child || this.disposed || this.degraded) return;
    try {
      await this.rpc({ id: 0, op: 'unsubscribe', subId });
    } catch (err) {
      this.deps.log.debug('unsubscribe rpc failed (ignored)', {
        subId,
        err: String(err),
      });
    }
  }

  private ensureChild(): WatcherHostChildLike {
    if (this.child) return this.child;
    const child = this.deps.fork();
    this.child = child;
    child.on('message', (msg) => this.handleMessage(msg as WatcherHostMessage));
    child.on('exit', (code) => this.handleExit(child, code));
    (child as unknown as { on(e: 'error', cb: (err: Error) => void): void }).on(
      'error',
      (err) => {
        this.deps.log.error('watcher host error event', { err: String(err) });
        if (this.child === child) this.handleExit(child, 1);
      },
    );
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.stableTimer = setTimeout(() => {
      this.consecutiveCrashes = 0;
    }, STABLE_RESET_MS);
    this.stableTimer.unref?.();
    return child;
  }

  private rpc(req: WatcherHostRequest): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error('watcher host client disposed'));
    }
    if (this.degraded) {
      return Promise.reject(new Error('watcher host degraded'));
    }
    const child = this.ensureChild();
    const id = this.nextRpcId++;
    const msg: WatcherHostRequest = { ...req, id };
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.handleRpcTimeout(id, req, child);
      }, RPC_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.postMessage(msg);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleRpcTimeout(id: number, req: WatcherHostRequest, child: WatcherHostChildLike): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.reject(new Error(`watcher host rpc timeout: ${req.op}`));

    if (this.child !== child || this.disposed) return;
    this.deps.log.warn('watcher host rpc timeout, killing wedged host', {
      op: req.op,
      id,
    });
    try {
      child.kill();
    } catch (err) {
      this.deps.log.warn('failed to kill watcher host after rpc timeout', { err: String(err) });
    }
    this.handleExit(child, 1, { hadPendingRpc: true });
  }

  private handleMessage(msg: WatcherHostMessage): void {
    if (msg.kind === 'response') {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) entry.resolve();
      else entry.reject(new Error(msg.error));
      return;
    }
    switch (msg.event) {
      case 'fs-events':
        this.subs.get(msg.subId)?.onEvents(msg.events);
        break;
      case 'watch-error': {
        const sub = this.subs.get(msg.subId);
        this.deps.log.warn('watcher error from host', {
          subId: msg.subId,
          dir: sub?.dir,
          message: msg.message,
        });
        sub?.onError?.(msg.message);
        break;
      }
      case 'resync': {
        const sub = this.subs.get(msg.subId);
        this.deps.log.warn('watcher lost events, subscriber must reread', {
          subId: msg.subId,
          reason: 'events-dropped',
        });
        sub?.onResync?.();
        break;
      }
      case 'log':
        this.deps.log[msg.level](`[watcher-host] ${msg.message}`);
        break;
    }
  }

  private handleExit(
    child: WatcherHostChildLike,
    code: number,
    opts: { hadPendingRpc?: boolean } = {},
  ): void {
    if (this.child !== child) return;
    this.child = null;
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
    const hadPendingRpc = opts.hadPendingRpc === true || this.pending.size > 0;
    this.rejectAllPending(new Error(`watcher host exited (code=${code})`));
    if (this.disposed) return;

    if (this.subs.size === 0 && !hadPendingRpc) {
      this.deps.log.info(`watcher host exited (code=${code}), no active subs, lazy refork`);
      return;
    }

    this.consecutiveCrashes++;
    if (this.consecutiveCrashes > MAX_CONSECUTIVE_CRASHES) {
      this.degraded = true;
      this.deps.log.error(
        `watcher host crashed ${this.consecutiveCrashes} times consecutively — degrading, file watching disabled until app restart`,
      );
      for (const sub of this.subs.values()) {
        sub.onError?.('watcher host degraded');
      }
      this.subs.clear();
      return;
    }

    const delay = this.nextRestartDelayMs();
    if (this.subs.size === 0) {
      this.armRestartBackoffOnly(delay);
      this.deps.log.warn(
        `watcher host exited (code=${code}) while RPC pending, lazy refork after ${delay}ms (attempt ${this.consecutiveCrashes}/${MAX_CONSECUTIVE_CRASHES})`,
      );
      return;
    }

    this.deps.log.warn(
      `watcher host exited unexpectedly (code=${code}), restarting in ${delay}ms (attempt ${this.consecutiveCrashes}/${MAX_CONSECUTIVE_CRASHES}, subs=${this.subs.size})`,
    );
    this.restartTimer = setTimeout(() => {
      this.finishRestartTimer();
      void this.resubscribeAll();
    }, delay);
    this.restartTimer.unref?.();
  }

  private nextRestartDelayMs(): number {
    return Math.min(
      RESTART_BACKOFF_BASE_MS * 2 ** (this.consecutiveCrashes - 1),
      RESTART_BACKOFF_MAX_MS,
    );
  }

  private armRestartBackoffOnly(delay: number): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.finishRestartTimer();
    }, delay);
    this.restartTimer.unref?.();
  }

  private waitForRestartBackoff(): Promise<void> | null {
    if (!this.restartTimer) return null;
    return new Promise<void>((resolve) => {
      this.restartBackoffWaiters.add(resolve);
    });
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.releaseRestartBackoffWaiters();
  }

  private finishRestartTimer(): void {
    this.restartTimer = null;
    this.releaseRestartBackoffWaiters();
  }

  private releaseRestartBackoffWaiters(): void {
    const waiters = [...this.restartBackoffWaiters];
    this.restartBackoffWaiters.clear();
    for (const resolve of waiters) resolve();
  }

  private async resubscribeAll(): Promise<void> {
    if (this.disposed || this.degraded) return;
    for (const sub of [...this.subs.values()]) {
      if (this.disposed || this.degraded || !this.subs.has(sub.subId)) continue;
      try {
        await this.rpc({ id: 0, op: 'subscribe', subId: sub.subId, dir: sub.dir, ignore: sub.ignore });
      } catch (err) {
        if (this.disposed || this.degraded) return;
        const message = `watcher host resubscribe failed: ${String(err)}`;
        this.deps.log.warn('resubscribe failed after watcher host restart', {
          dir: sub.dir,
          err: String(err),
        });
        sub.onError?.(message);
        if (!this.child || this.restartTimer) break;
        continue;
      }
      if (this.subs.has(sub.subId)) sub.onResync?.();
    }
    this.deps.log.info(`watcher host restarted, ${this.subs.size} subscription(s) restored`);
  }

  private rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }
}
