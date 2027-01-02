export interface CommandGateLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  debug?(message: string, meta?: Record<string, unknown>): void;
}

export type CommandGateAdmission =
  | 'immediate'
  | 'queued'
  | 'wait-timeout'
  | 'refused'
  | 'aborted';

export interface CommandGateRequest {
  toolUseId: string;
  sessionId: string;
  heavy?: boolean;
  background?: boolean;
  releasedOnExit?: boolean;
  giveUpAfterMs?: number;
  signal?: AbortSignal;
  subagentId?: string;
}

export interface CommandConcurrencyGate {
  acquire(args: CommandGateRequest): Promise<CommandGateAdmission>;
  release(toolUseId: string, reason: string, expectedSessionId?: string): void;
  releaseForeground(toolUseId: string, reason: string, expectedSessionId?: string): void;
  moveToBackground(toolUseId: string, reason: string, expectedSessionId?: string): void;
  releaseSession(
    sessionId: string,
    reason: string,
    options?: { mainThreadOnly?: boolean; subagentId?: string; foregroundOnly?: boolean },
  ): void;
  snapshot(): { running: number; queued: number };
}

export interface CommandConcurrencyGateOptions {
  readMaxConcurrent: () => number | { total: number; heavy: number };
  log: CommandGateLogger;
  hasSpareCapacity?: () => boolean;
  queueWaitMaxMs?: number;
  queueWaitHardMaxMs?: number;
  overflowSpacingMs?: number;
  runningTtlMs?: number;
  exitTrackedTtlMs?: number;
  repumpIntervalMs?: number;
  now?: () => number;
}

const DEFAULT_QUEUE_WAIT_MAX_MS = 120_000;
export const COMMAND_QUEUE_WAIT_HARD_MAX_MS = 10 * 60_000;
const DEFAULT_OVERFLOW_SPACING_MS = 30_000;
const DEFAULT_RUNNING_TTL_MS = 30 * 60_000;
const DEFAULT_EXIT_TRACKED_TTL_MS = 2 * 60 * 60_000 + 60_000;
const DEFAULT_REPUMP_INTERVAL_MS = 1_000;

interface Slot {
  heavy: boolean;
  background: boolean;
  releasedOnExit: boolean;
  toolUseId: string;
  sessionId: string;
  subagentId?: string;
}

interface RunningEntry extends Slot {
  admittedAt: number;
}

interface Waiter extends Slot {
  queuedAt: number;
  giveUpAt: number;
  resolve: (admission: CommandGateAdmission) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface CommandLimit {
  total: number;
  heavy: number;
}

function slotKey(sessionId: string, toolUseId: string): string {
  return `${sessionId}\0${toolUseId}`;
}

function creditKey(sessionId: string, heavy: boolean): string {
  return `${sessionId}\0${heavy ? 'heavy' : 'light'}`;
}

export function createCommandConcurrencyGate(
  options: CommandConcurrencyGateOptions,
): CommandConcurrencyGate {
  const log = options.log;
  const now = options.now ?? Date.now;
  const hasSpareCapacity = options.hasSpareCapacity ?? (() => true);
  const queueWaitMaxMs = options.queueWaitMaxMs ?? DEFAULT_QUEUE_WAIT_MAX_MS;
  const queueWaitHardMaxMs = Math.max(queueWaitMaxMs, options.queueWaitHardMaxMs ?? COMMAND_QUEUE_WAIT_HARD_MAX_MS);
  const overflowSpacingMs = options.overflowSpacingMs ?? DEFAULT_OVERFLOW_SPACING_MS;
  const runningTtlMs = options.runningTtlMs ?? DEFAULT_RUNNING_TTL_MS;
  const exitTrackedTtlMs = options.exitTrackedTtlMs ?? DEFAULT_EXIT_TRACKED_TTL_MS;
  const repumpIntervalMs = options.repumpIntervalMs ?? DEFAULT_REPUMP_INTERVAL_MS;

  const running = new Map<string, RunningEntry>();
  const queue: Waiter[] = [];
  const refusedSince = new Map<string, { queuedAt: number; refusedAt: number }>();
  let lastOverflowAt = -Infinity;
  let repumpTimer: ReturnType<typeof setInterval> | null = null;

  function ensureRepumpTimer(): void {
    if (repumpTimer !== null || queue.length === 0) return;
    repumpTimer = setInterval(() => {
      pump();
      if (queue.length === 0 && repumpTimer !== null) {
        clearInterval(repumpTimer);
        repumpTimer = null;
      }
    }, repumpIntervalMs);
    (repumpTimer as { unref?: () => void }).unref?.();
  }

  function readLimit(): CommandLimit {
    try {
      const limit = options.readMaxConcurrent();
      if (typeof limit === 'object') return limit;
      const total = Number.isFinite(limit) ? limit : 0;
      return { total, heavy: total };
    } catch (err) {
      log.warn('command gate limit read failed, treating as unlimited', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { total: 0, heavy: 0 };
    }
  }

  function fits(slot: Pick<Slot, 'heavy' | 'background'>, limit: CommandLimit): boolean {
    const total = limit.total > 0 ? limit.total : Infinity;
    const heavyMax = Math.min(limit.heavy > 0 ? limit.heavy : Infinity, total);
    let foreground = 0;
    let heavy = 0;
    for (const entry of running.values()) {
      if (!entry.background) foreground += 1;
      if (entry.heavy) heavy += 1;
    }
    if (!slot.background && foreground >= total) return false;
    return !slot.heavy || heavy < heavyMax;
  }

  function sweepStaleRunning(): void {
    for (const [key, entry] of running) {
      const heldMs = now() - entry.admittedAt;
      if (heldMs < (entry.releasedOnExit ? exitTrackedTtlMs : runningTtlMs)) continue;
      running.delete(key);
      log.warn('command gate reclaimed stale slot (release event lost?)', {
        toolUseId: entry.toolUseId,
        sessionId: entry.sessionId,
        heldMs,
      });
    }
  }

  function clearRefusedCredit(slot: Pick<Slot, 'sessionId' | 'heavy' | 'background'>): void {
    if (slot.heavy) refusedSince.delete(creditKey(slot.sessionId, true));
    if (!slot.background) refusedSince.delete(creditKey(slot.sessionId, false));
  }

  function admit(slot: Slot): void {
    clearRefusedCredit(slot);
    running.set(slotKey(slot.sessionId, slot.toolUseId), {
      toolUseId: slot.toolUseId,
      sessionId: slot.sessionId,
      heavy: slot.heavy,
      background: slot.background,
      releasedOnExit: slot.releasedOnExit,
      admittedAt: now(),
      ...(slot.subagentId ? { subagentId: slot.subagentId } : {}),
    });
  }

  function settleWaiter(waiter: Waiter, admission: CommandGateAdmission): void {
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
    waiter.resolve(admission);
  }

  function removeWaiter(waiter: Waiter): boolean {
    const idx = queue.indexOf(waiter);
    if (idx < 0) return false;
    queue.splice(idx, 1);
    return true;
  }

  function admitOverdue(limit: CommandLimit): void {
    const at = now();
    if (at - lastOverflowAt < overflowSpacingMs) return;
    const waiter = queue.reduce<Waiter | undefined>((oldest, item) => (
      !oldest || item.queuedAt < oldest.queuedAt ? item : oldest
    ), undefined);
    if (!waiter) return;
    const waitedMs = at - waiter.queuedAt;
    if (waitedMs < queueWaitMaxMs || (waitedMs < queueWaitHardMaxMs && !hasSpareCapacity())) return;
    lastOverflowAt = at;
    removeWaiter(waiter);
    admit(waiter);
    log.warn('command gate queue wait timed out, admitting one over limit', {
      toolUseId: waiter.toolUseId,
      sessionId: waiter.sessionId,
      waitedMs,
      running: running.size,
      queued: queue.length,
      limit: limit.total,
    });
    settleWaiter(waiter, 'wait-timeout');
  }

  function takeInheritedQueuedAt(sessionId: string, heavy: boolean, at: number): number {
    for (const [id, entry] of refusedSince) {
      if (at - entry.refusedAt >= queueWaitMaxMs) refusedSince.delete(id);
    }
    const key = creditKey(sessionId, heavy);
    const entry = refusedSince.get(key);
    if (!entry) return at;
    refusedSince.delete(key);
    return entry.queuedAt;
  }

  function refuseExpired(): void {
    const at = now();
    for (const waiter of queue.filter((item) => item.giveUpAt <= at)) {
      removeWaiter(waiter);
      const key = creditKey(waiter.sessionId, waiter.heavy);
      const existing = refusedSince.get(key);
      const queuedAt = existing && at - existing.refusedAt < queueWaitMaxMs
        ? Math.min(existing.queuedAt, waiter.queuedAt)
        : waiter.queuedAt;
      refusedSince.set(key, { queuedAt, refusedAt: at });
      settleWaiter(waiter, 'refused');
    }
  }

  function pump(): void {
    sweepStaleRunning();
    if (queue.length === 0) return;
    const limit = readLimit();
    for (const waiter of [...queue]) {
      if (!fits(waiter, limit)) continue;
      removeWaiter(waiter);
      admit(waiter);
      settleWaiter(waiter, 'queued');
    }
    admitOverdue(limit);
    refuseExpired();
  }

  function acquire(args: CommandGateRequest): Promise<CommandGateAdmission> {
    const { toolUseId, sessionId, signal, subagentId, heavy = false, background = false } = args;
    if (signal?.aborted) return Promise.resolve('aborted');
    if (background && !heavy) return Promise.resolve('immediate');
    const slot: Slot = {
      toolUseId, sessionId, heavy, background,
      releasedOnExit: args.releasedOnExit === true,
      ...(subagentId ? { subagentId } : {}),
    };
    pump();
    const active = running.get(slotKey(sessionId, toolUseId));
    if (active) {
      admit({ ...slot, heavy: active.heavy || heavy, subagentId: subagentId ?? active.subagentId });
      return Promise.resolve('immediate');
    }
    const limit = readLimit();
    if (fits(slot, limit)) {
      admit(slot);
      return Promise.resolve('immediate');
    }

    return new Promise<CommandGateAdmission>((resolve) => {
      const at = now();
      const waiter: Waiter = {
        ...slot,
        queuedAt: takeInheritedQueuedAt(sessionId, heavy, at),
        giveUpAt: args.giveUpAfterMs === undefined ? Infinity : at + args.giveUpAfterMs,
        resolve,
        signal,
      };
      if (signal) {
        const onAbort = () => {
          if (!removeWaiter(waiter)) return;
          settleWaiter(waiter, 'aborted');
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      queue.push(waiter);
      ensureRepumpTimer();
      log.debug?.('command gate queued', {
        toolUseId,
        sessionId,
        running: running.size,
        queued: queue.length,
        limit: limit.total,
        heavyLimit: limit.heavy,
      });
    });
  }

  function findRunning(toolUseId: string, sessionId?: string): RunningEntry | undefined {
    if (sessionId !== undefined) return running.get(slotKey(sessionId, toolUseId));
    return [...running.values()].find((entry) => entry.toolUseId === toolUseId);
  }

  function release(toolUseId: string, reason: string, expectedSessionId?: string): void {
    const entry = findRunning(toolUseId, expectedSessionId);
    if (entry) {
      running.delete(slotKey(entry.sessionId, entry.toolUseId));
      log.debug?.('command gate released', {
        toolUseId: entry.toolUseId,
        reason,
        heldMs: now() - entry.admittedAt,
        running: running.size,
        queued: queue.length,
      });
      pump();
      return;
    }
    const waiter = queue.find((item) => item.toolUseId === toolUseId
      && (expectedSessionId === undefined || item.sessionId === expectedSessionId));
    if (waiter && removeWaiter(waiter)) settleWaiter(waiter, 'aborted');
  }

  function releaseForeground(toolUseId: string, reason: string, expectedSessionId?: string): void {
    if (findRunning(toolUseId, expectedSessionId)?.background) return;
    release(toolUseId, reason, expectedSessionId);
  }

  function moveToBackground(toolUseId: string, reason: string, expectedSessionId?: string): void {
    const entry = findRunning(toolUseId, expectedSessionId);
    if (!entry?.heavy) {
      release(toolUseId, reason, expectedSessionId);
      return;
    }
    if (entry.background) return;
    entry.background = true;
    entry.releasedOnExit = true;
    pump();
  }

  function releaseSession(
    sessionId: string,
    reason: string,
    releaseOptions?: { mainThreadOnly?: boolean; subagentId?: string; foregroundOnly?: boolean },
  ): void {
    if (!releaseOptions?.foregroundOnly && !releaseOptions?.mainThreadOnly && releaseOptions?.subagentId === undefined) {
      refusedSince.delete(creditKey(sessionId, true));
      refusedSince.delete(creditKey(sessionId, false));
    }
    const matchesTarget = (slot: Slot): boolean => {
      if (slot.sessionId !== sessionId) return false;
      if (releaseOptions?.foregroundOnly && slot.background) return false;
      if (releaseOptions?.subagentId !== undefined) return slot.subagentId === releaseOptions.subagentId;
      return releaseOptions?.mainThreadOnly !== true || !slot.subagentId;
    };
    let removed = 0;
    for (const [key, entry] of running) {
      if (!matchesTarget(entry)) continue;
      running.delete(key);
      removed += 1;
    }
    const waiters = queue.filter(matchesTarget);
    for (const waiter of waiters) {
      if (removeWaiter(waiter)) settleWaiter(waiter, 'aborted');
    }
    if (removed > 0 || waiters.length > 0) {
      log.info('command gate session cleanup', {
        sessionId,
        reason,
        releasedRunning: removed,
        cancelledQueued: waiters.length,
      });
      pump();
    }
  }

  return {
    acquire,
    release,
    releaseForeground,
    moveToBackground,
    releaseSession,
    snapshot: () => ({ running: running.size, queued: queue.length }),
  };
}
