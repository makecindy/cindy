import type { InstalledGhost } from '../../shared/ghost.js';
import { isResidentBrowserGhost } from './residentGhost.js';
import type { GhostRuntimeState } from './runtime/GhostRuntime.js';

/**
 * GhostIdleReaper — 非常驻插件逻辑页（隐藏 BrowserWindow）的闲置熄灯控制器。
 *
 * `GhostRuntime` 自身保持纯状态机；长期运行中，每次按需调用工具或打开设置/面板都会
 * 拉起一个独立 Chromium 渲染进程（约 115–210 MB）。本模块在满足全部安全前提时
 * 回收已闲置超过宽限期的非常驻逻辑页，下次工具调用、面板 `/wake`、事件订阅或设备
 * 同步均会按既有路径透明重新拉起，不破坏任何存量插件兼容契约。
 */
export const DEFAULT_GHOST_IDLE_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_GHOST_IDLE_SWEEP_INTERVAL_MS = 60_000;

export interface GhostIdleReaperDeps {
  listRuntimeStates(): Record<string, GhostRuntimeState>;
  getGhost(id: string): InstalledGhost | null;
  stopRuntime(id: string): void;
  /** True when an enabled automation is subscribed to this plugin's routineEvents. */
  isEventSubscribed(id: string): boolean;
  /** True when any panel/view `<webview>` for this plugin instance is mounted. */
  hasActivePanel(id: string): boolean;
  /** True when any tool call, host tool call, fs/network/node/errand/cindy/app work is in flight. */
  isBusy(id: string): boolean;
  /** Last recorded runtime activity timestamp (ms), or null if none recorded. */
  getLastActivityAt(id: string): number | null;
  idleTimeoutMs?: number;
  sweepIntervalMs?: number;
  now?: () => number;
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
  };
}

export class GhostIdleReaper {
  private readonly idleTimeoutMs: number;
  private readonly sweepIntervalMs: number;
  private readonly now: () => number;
  private readonly runningSince = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(private readonly deps: GhostIdleReaperDeps) {
    this.idleTimeoutMs = Math.max(1_000, deps.idleTimeoutMs ?? DEFAULT_GHOST_IDLE_TIMEOUT_MS);
    this.sweepIntervalMs = Math.max(1_000, deps.sweepIntervalMs ?? DEFAULT_GHOST_IDLE_SWEEP_INTERVAL_MS);
    this.now = deps.now ?? Date.now;
  }

  /** Record runtime state transitions so newly running sandboxes receive a full grace window. */
  onRuntimeStateChanged(id: string, state: GhostRuntimeState): void {
    if (this.disposed) return;
    if (state === 'running') {
      this.runningSince.set(id, this.now());
      this.ensureTimer();
    } else if (state !== 'starting') {
      this.runningSince.delete(id);
      if (this.runningSince.size === 0) this.clearTimer();
    }
  }

  /** Evaluate all running plugin logic pages and stop those safely idle past the grace window. */
  sweep(): string[] {
    if (this.disposed) return [];
    const nowMs = this.now();
    const states = this.deps.listRuntimeStates();
    const stopped: string[] = [];
    let anyRunning = false;

    for (const [id, state] of Object.entries(states)) {
      if (state !== 'running') {
        if (state !== 'starting') this.runningSince.delete(id);
        continue;
      }
      anyRunning = true;
      const ghost = this.deps.getGhost(id);
      if (!ghost) {
        // Stale sandbox whose installation is no longer present: safe to reclaim.
        this.runningSince.delete(id);
        this.deps.stopRuntime(id);
        stopped.push(id);
        continue;
      }
      if (isResidentBrowserGhost(ghost.manifest)) continue;
      if (ghost.manifest.routineEvents && this.deps.isEventSubscribed(id)) continue;
      if (this.deps.hasActivePanel(id)) continue;
      if (this.deps.isBusy(id)) continue;

      const startedAt = this.runningSince.get(id) ?? nowMs;
      if (!this.runningSince.has(id)) this.runningSince.set(id, startedAt);
      const lastActivity = this.deps.getLastActivityAt(id) ?? 0;
      const lastActiveAt = Math.max(startedAt, lastActivity);
      if (nowMs - lastActiveAt < this.idleTimeoutMs) continue;

      this.runningSince.delete(id);
      this.deps.stopRuntime(id);
      this.deps.log?.info('ghost sandbox idle-stopped', {
        id,
        idleMs: nowMs - lastActiveAt,
      });
      stopped.push(id);
    }

    if (!anyRunning) this.clearTimer();
    return stopped;
  }

  reset(): void {
    this.runningSince.clear();
    this.clearTimer();
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
  }

  private ensureTimer(): void {
    if (this.disposed || this.timer) return;
    this.timer = setInterval(() => {
      this.sweep();
    }, this.sweepIntervalMs);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }
}
