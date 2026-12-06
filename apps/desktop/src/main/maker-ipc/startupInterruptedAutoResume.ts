/**
 * 启动期无人值守中断任务自动恢复 —— 应用重启后，自动找出上次运行中被打断的任务
 * (`activeTurnStartedAt > lastTurnEndedAt`，复用 `listInterruptedResumeCandidateRows`)：
 *
 * - 若当前网络已连通：按固定步长（1.5s，最大 30s）错峰自动继续每个符合条件的任务，
 *   不卡在弹窗等待人工逐条点击，并返回 `{ mode: 'resumed', count }` 给 renderer 弹轻量提示。
 *   批次与每次派发结果经 `onBatchScheduled` / `onDispatchSettled` 通知，侧栏据此把这些任务
 *   显示为「等待自动继续」而不是出错（见 startupAutoContinuePending.ts）。
 * - 若启动时仍处于断网／代理不可达：把每个符合条件的任务挂入持久化 `networkRecoveryAutoResume`
 *   （24 小时上限，跨重启保留），网络恢复后自动错峰继续，并返回 `{ mode: 'waiting-network', count }`。
 * - 若用户显式关闭了 `interruptedTurnAutoResume` 总开关：不自动继续，返回 `{ mode: 'disabled', count: 0 }`，
 *   回退保留弹窗与单会话横幅。
 *
 * 总开关打开时，这里不接的中断任务（远程 Lead、无法续跑的 Orca Worker 等不符合条件的，以及错峰派发时
 * 放弃或失败的）仍要回到批量「继续上次中断的任务」弹窗。`isCovering` 只对本 runner 已接管且
 * 尚未放弃的会话返回 true，`whenDispatchesSettled` 等错峰派发全部有结果，供弹窗候选排除。
 */

import {
  NETWORK_RECOVERY_STAGGER_MAX_MS,
  NETWORK_RECOVERY_STAGGER_STEP_MS,
} from './networkRecoveryAutoResume.js';

export interface StartupInterruptedAutoResumeSummary {
  mode: 'resumed' | 'waiting-network' | 'disabled' | 'none';
  count: number;
}

export interface StartupInterruptedCandidate {
  sessionId: string;
  interruptedAt: number;
}

export interface StartupInterruptedAutoResumeDeps {
  isAutoResumeEnabled(): boolean;
  listCandidates(): Promise<readonly StartupInterruptedCandidate[]>;
  /** Filter out sessions already running, paused, shared, Goal-owned, or already waiting. */
  isEligible(sessionId: string): Promise<boolean>;
  /** A previous startup wait expired and must not be re-armed by this scan. */
  isAutoResumeStopped(sessionId: string): Promise<boolean>;
  probeConnectivity(): Promise<boolean>;
  /** Re-verify immediately before staggered dispatch in case the user took over. */
  isStillEligible(sessionId: string): Promise<boolean>;
  resumeSessionNow(sessionId: string): Promise<boolean>;
  parkForNetworkRecovery(sessionId: string): Promise<boolean>;
  /** The online batch is decided: these tasks are about to be continued in order. */
  onBatchScheduled?(sessionIds: readonly string[]): void;
  /** One staggered dispatch finished; `continued` is true when the continuation was queued. */
  onDispatchSettled?(sessionId: string, continued: boolean): void;
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  log(message: string, fields?: Record<string, unknown>): void;
}

export class StartupInterruptedAutoResumeRunner {
  private readonly timers = new Set<unknown>();
  private readonly covering = new Set<string>();
  private pendingDispatches = 0;
  private settledWaiters: Array<() => void> = [];
  private cancelled = false;

  constructor(private readonly deps: StartupInterruptedAutoResumeDeps) {}

  cancel(): void {
    this.cancelled = true;
    for (const handle of this.timers) {
      this.deps.clearTimer(handle);
    }
    this.timers.clear();
    this.pendingDispatches = 0;
    this.flushSettledWaiters();
  }

  /** Whether this runner has taken over the session (scheduled or parked) and not given it up. */
  isCovering(sessionId: string): boolean {
    return this.covering.has(sessionId);
  }

  /** Resolves once every scheduled staggered dispatch has finished, or the runner is cancelled. */
  whenDispatchesSettled(): Promise<void> {
    if (this.cancelled || this.pendingDispatches === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.settledWaiters.push(resolve);
    });
  }

  private flushSettledWaiters(): void {
    const waiters = this.settledWaiters;
    this.settledWaiters = [];
    for (const resolve of waiters) resolve();
  }

  async run(): Promise<StartupInterruptedAutoResumeSummary> {
    if (this.cancelled) return { mode: 'none', count: 0 };
    if (!this.deps.isAutoResumeEnabled()) {
      return { mode: 'disabled', count: 0 };
    }

    const rawCandidates = await this.deps.listCandidates();
    if (this.cancelled) return { mode: 'none', count: 0 };
    if (rawCandidates.length === 0) return { mode: 'none', count: 0 };

    // Most recently active tasks resume first.
    const ordered = [...rawCandidates].sort((a, b) => b.interruptedAt - a.interruptedAt);
    const eligible: string[] = [];
    for (const candidate of ordered) {
      if (this.cancelled) return { mode: 'none', count: 0 };
      const ok = await this.deps.isEligible(candidate.sessionId).catch(() => false);
      if (ok && !(await this.deps.isAutoResumeStopped(candidate.sessionId).catch(() => false))) {
        eligible.push(candidate.sessionId);
      }
    }
    if (this.cancelled || eligible.length === 0) {
      return { mode: 'none', count: 0 };
    }

    const online = await this.deps.probeConnectivity().catch(() => false);
    if (this.cancelled) return { mode: 'none', count: 0 };

    if (online) {
      this.pendingDispatches = eligible.length;
      this.deps.onBatchScheduled?.(eligible);
      eligible.forEach((sessionId, index) => {
        this.covering.add(sessionId);
        const delayMs = Math.min(
          index * NETWORK_RECOVERY_STAGGER_STEP_MS,
          NETWORK_RECOVERY_STAGGER_MAX_MS,
        );
        const handle = this.deps.setTimer(() => {
          this.timers.delete(handle);
          void this.dispatchStaggeredResume(sessionId);
        }, delayMs);
        this.timers.add(handle);
      });
      this.deps.log('startup interrupted auto-resume scheduled (online)', {
        count: eligible.length,
      });
      return { mode: 'resumed', count: eligible.length };
    }

    let parked = 0;
    for (const sessionId of eligible) {
      if (this.cancelled) break;
      const ok = await this.deps.parkForNetworkRecovery(sessionId).catch((error) => {
        this.deps.log('startup interrupted auto-resume park failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      });
      if (ok) {
        parked += 1;
        this.covering.add(sessionId);
      }
    }
    this.deps.log('startup interrupted auto-resume parked for network recovery (offline)', {
      eligible: eligible.length,
      parked,
    });
    return parked > 0 ? { mode: 'waiting-network', count: parked } : { mode: 'none', count: 0 };
  }

  private async dispatchStaggeredResume(sessionId: string): Promise<void> {
    let continued = false;
    try {
      if (this.cancelled) return;
      if (!(await this.deps.isStillEligible(sessionId))) return;
      if (this.cancelled) return;
      continued = await this.deps.resumeSessionNow(sessionId);
    } catch (error) {
      this.deps.log('startup interrupted auto-resume dispatch failed', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      // Given up or failed: hand the task back to the manual batch resume dialog.
      if (!continued) this.covering.delete(sessionId);
      if (!this.cancelled) {
        // Skipped (user took over), failed and queued dispatches all settle this batch item.
        this.deps.onDispatchSettled?.(sessionId, continued);
        if (this.pendingDispatches > 0) {
          this.pendingDispatches -= 1;
          if (this.pendingDispatches === 0) this.flushSettledWaiters();
        }
      }
    }
  }
}
