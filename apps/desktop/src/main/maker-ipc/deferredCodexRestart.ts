import { isCredentialModeSwitchBusyError } from '../maker-host/codex-credential-switch.js';

const DEFERRED_RESTART_RETRY_DELAY_MS = 10_000;

export interface DeferredCodexRestartDeps {
  restart: (applyRuntime: () => Promise<boolean>) => Promise<void>;
  hasBusyLocalCodexSession: () => boolean;
  listLocalCodexSessionIds: () => string[];
  onApplied?: (sessionIds: string[]) => void;
  onQueueGateReleased?: (sessionIds: string[]) => void;
  retryDelayMs?: number;
  logger?: {
    info: (message: string, meta?: Record<string, unknown>) => void;
    warn: (message: string, meta?: Record<string, unknown>) => void;
  };
}

export class DeferredCodexRestartService {
  private pending = false;
  private readonly pendingSessionIds = new Set<string>();
  private pendingApplyRuntime: (() => Promise<void>) | null = null;
  private applying = false;
  private generation = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: DeferredCodexRestartDeps) {}

  isPending(): boolean {
    return this.pending;
  }

  isSessionRestarting(sessionId: string): boolean {
    return this.pending && this.applying && this.pendingSessionIds.has(sessionId);
  }

  schedule(reason: string, applyRuntime?: () => Promise<void>): void {
    const alreadyPending = this.pending;
    this.pending = true;
    if (applyRuntime !== undefined) {
      this.pendingApplyRuntime = applyRuntime;
    } else if (this.applying && !this.pendingApplyRuntime) {
      this.pendingApplyRuntime = async () => {};
    }
    if (!alreadyPending) {
      this.scheduleRetry();
    }
    this.deps.logger?.info('deferred codex restart scheduled', { reason, merged: alreadyPending });
  }

  takePendingApplyRuntime(): (() => Promise<void>) | null {
    if (!this.pending) return null;
    const callback = this.pendingApplyRuntime;
    this.pendingApplyRuntime = null;
    return callback;
  }

  onSessionSettled(): void {
    if (!this.pending) return;
    void this.tryApply();
  }

  async flushBeforeLocalCodexSessionStart(): Promise<boolean> {
    if (!this.pending) return false;
    await this.tryApply();
    return true;
  }

  clear(): void {
    this.generation += 1;
    this.clearRetry();
    this.pending = false;
    this.pendingApplyRuntime = null;
    this.pendingSessionIds.clear();
  }

  listGatedSessionIds(): string[] {
    if (!this.pending) return [];
    try {
      for (const id of this.deps.listLocalCodexSessionIds()) this.pendingSessionIds.add(id);
    } catch {
    }
    return [...this.pendingSessionIds];
  }

  private async tryApply(): Promise<void> {
    if (!this.pending || this.applying) return;
    const gen = this.generation;
    let wakeSessionIds: string[] = [];
    this.applying = true;
    try {
      if (this.deps.hasBusyLocalCodexSession()) return;
      for (const id of this.deps.listLocalCodexSessionIds()) this.pendingSessionIds.add(id);
      wakeSessionIds = [...this.pendingSessionIds];
      await this.deps.restart(async () => {
        if (gen !== this.generation) return false;
        for (;;) {
          const applyRuntime = this.pendingApplyRuntime;
          if (!applyRuntime) break;
          this.pendingApplyRuntime = null;
          try {
            await applyRuntime();
          } catch (err) {
            this.deps.logger?.warn('deferred memory runtime apply failed; proceeding with restart', {
              error: err instanceof Error ? err.message : String(err),
            });
          }
          if (gen !== this.generation) return false;
        }
        return true;
      });
      if (gen !== this.generation) {
        return;
      }
      if (this.pendingApplyRuntime) {
        return;
      }
      const sessionIds = [...this.pendingSessionIds];
      this.pendingSessionIds.clear();
      this.pending = false;
      this.clearRetry();
      this.deps.logger?.info('deferred codex restart applied', {
        wokenSessions: sessionIds.length,
      });
      try {
        this.deps.onApplied?.(sessionIds);
      } catch (err) {
        this.deps.logger?.warn('deferred codex restart: onApplied hook failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } catch (err) {
      if (!isCredentialModeSwitchBusyError(err)) {
        this.deps.logger?.warn('deferred codex restart failed; will retry', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      this.applying = false;
      if (gen === this.generation && wakeSessionIds.length > 0) {
        try {
          this.deps.onQueueGateReleased?.(wakeSessionIds);
        } catch (err) {
          this.deps.logger?.warn('deferred codex restart: queue wake failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }

  private scheduleRetry(): void {
    this.clearRetry();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.pending) return;
      void this.tryApply().finally(() => {
        if (this.pending && !this.retryTimer) {
          this.scheduleRetry();
        }
      });
    }, this.deps.retryDelayMs ?? DEFERRED_RESTART_RETRY_DELAY_MS);
  }

  private clearRetry(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }
}

export interface MemoryChangeParts<T extends object> {
  persist: () => Promise<T>;
  applyRuntime?: () => Promise<void>;
  reason?: string;
  stillValid?: () => boolean;
}

export interface MemoryChangeWithCodexRestartDeps {
  prepare: () => Promise<void>;
  finalize: () => Promise<void>;
  cancel: () => void;
  scheduleDeferredRestart: (reason: string, applyRuntime?: () => Promise<void>) => void;
  clearDeferredRestart: () => void;
  takePendingApplyRuntime?: () => (() => Promise<void>) | null;
  logger?: {
    info: (message: string, meta?: Record<string, unknown>) => void;
    warn: (message: string, meta?: Record<string, unknown>) => void;
  };
}

export async function runMemoryChangeWithCodexRestart<T extends object>(
  deps: MemoryChangeWithCodexRestartDeps,
  parts: MemoryChangeParts<T>,
): Promise<T & { codexRestartDeferred: boolean }> {
  let prepared = false;
  try {
    await deps.prepare();
    prepared = true;
  } catch (err) {
    if (!isCredentialModeSwitchBusyError(err)) {
      throw err;
    }
    deps.logger?.info('codex busy during memory change; deferring live-session restart', {
      error: err.message,
    });
  }
  if (!prepared) {
    const result = await parts.persist();
    if (parts.stillValid && !parts.stillValid()) {
      deps.logger?.info('deferred codex restart not scheduled: change stale after persist', {
        reason: parts.reason ?? 'memory-change',
      });
      return { ...result, codexRestartDeferred: false };
    }
    deps.scheduleDeferredRestart(parts.reason ?? 'memory-change', parts.applyRuntime);
    return { ...result, codexRestartDeferred: true };
  }
  let changed = false;
  try {
    const result = await parts.persist();
    const stale = () => (parts.stillValid ? !parts.stillValid() : false);
    if (stale()) {
      deps.logger?.info('immediate codex restart skipped: change stale before runtime apply', {
        reason: parts.reason ?? 'memory-change',
      });
      return { ...result, codexRestartDeferred: false };
    }
    const runtime = parts.applyRuntime ?? deps.takePendingApplyRuntime?.() ?? null;
    if (runtime) await runtime();
    if (stale()) {
      deps.logger?.info('immediate codex restart skipped: change stale after runtime apply', {
        reason: parts.reason ?? 'memory-change',
      });
      return { ...result, codexRestartDeferred: false };
    }
    changed = true;
    deps.clearDeferredRestart();
    try {
      await deps.finalize();
    } catch (err) {
      deps.logger?.warn('codex restart failed after memory setting change', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return { ...result, codexRestartDeferred: false };
  } finally {
    if (!changed) {
      deps.cancel();
    }
  }
}
