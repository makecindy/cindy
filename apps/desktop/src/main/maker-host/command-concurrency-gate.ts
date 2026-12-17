export interface CommandGateLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  debug?(message: string, meta?: Record<string, unknown>): void;
}

export type CommandGateAdmission =
  | 'immediate'
  | 'queued'
  | 'wait-timeout'
  | 'aborted';

export interface CommandConcurrencyGate {
  acquire(args: {
    toolUseId: string;
    sessionId: string;
    signal?: AbortSignal;
  }): Promise<CommandGateAdmission>;
  release(toolUseId: string, reason: string): void;
  releaseSession(sessionId: string, reason: string): void;
  snapshot(): { running: number; queued: number };
}

export interface CommandConcurrencyGateOptions {
  readMaxConcurrent: () => number;
  log: CommandGateLogger;
  queueWaitMaxMs?: number;
  runningTtlMs?: number;
  repumpIntervalMs?: number;
  now?: () => number;
}

const DEFAULT_QUEUE_WAIT_MAX_MS = 120_000;
const DEFAULT_RUNNING_TTL_MS = 30 * 60_000;
const DEFAULT_REPUMP_INTERVAL_MS = 1_000;

interface RunningEntry {
  sessionId: string;
  admittedAt: number;
}

interface Waiter {
  toolUseId: string;
  sessionId: string;
  resolve: (admission: CommandGateAdmission) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export function createCommandConcurrencyGate(
  options: CommandConcurrencyGateOptions,
): CommandConcurrencyGate {
  const log = options.log;
  const now = options.now ?? Date.now;
  const queueWaitMaxMs = options.queueWaitMaxMs ?? DEFAULT_QUEUE_WAIT_MAX_MS;
  const runningTtlMs = options.runningTtlMs ?? DEFAULT_RUNNING_TTL_MS;
  const repumpIntervalMs = options.repumpIntervalMs ?? DEFAULT_REPUMP_INTERVAL_MS;

  const running = new Map<string, RunningEntry>();
  const queue: Waiter[] = [];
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

  function readLimit(): number {
    try {
      const limit = options.readMaxConcurrent();
      return Number.isFinite(limit) ? limit : 0;
    } catch (err) {
      log.warn('command gate limit read failed, treating as unlimited', {
        error: err instanceof Error ? err.message : String(err),
      });
      return 0;
    }
  }

  function hasFreeSlot(limit: number): boolean {
    return limit <= 0 || running.size < limit;
  }

  function sweepStaleRunning(): void {
    if (running.size === 0) return;
    const deadline = now() - runningTtlMs;
    for (const [id, entry] of running) {
      if (entry.admittedAt <= deadline) {
        running.delete(id);
        log.warn('command gate reclaimed stale slot (release event lost?)', {
          toolUseId: id,
          sessionId: entry.sessionId,
          heldMs: now() - entry.admittedAt,
        });
      }
    }
  }

  function admit(toolUseId: string, sessionId: string): void {
    running.set(toolUseId, { sessionId, admittedAt: now() });
  }

  function settleWaiter(waiter: Waiter, admission: CommandGateAdmission): void {
    clearTimeout(waiter.timer);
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

  function pump(): void {
    sweepStaleRunning();
    while (queue.length > 0) {
      const limit = readLimit();
      if (!hasFreeSlot(limit)) return;
      const waiter = queue.shift()!;
      admit(waiter.toolUseId, waiter.sessionId);
      settleWaiter(waiter, 'queued');
    }
  }

  function acquire(args: {
    toolUseId: string;
    sessionId: string;
    signal?: AbortSignal;
  }): Promise<CommandGateAdmission> {
    const { toolUseId, sessionId, signal } = args;
    if (signal?.aborted) {
      return Promise.resolve('aborted');
    }
    pump();
    if (running.has(toolUseId)) {
      admit(toolUseId, sessionId);
      return Promise.resolve('immediate');
    }
    const limit = readLimit();
    if (queue.length === 0 && hasFreeSlot(limit)) {
      admit(toolUseId, sessionId);
      return Promise.resolve('immediate');
    }

    return new Promise<CommandGateAdmission>((resolve) => {
      const waiter: Waiter = {
        toolUseId,
        sessionId,
        resolve,
        signal,
        timer: setTimeout(() => {
          if (!removeWaiter(waiter)) return;
          admit(toolUseId, sessionId);
          log.warn('command gate queue wait timed out, admitting over limit', {
            toolUseId,
            sessionId,
            waitedMs: queueWaitMaxMs,
            running: running.size,
            limit: readLimit(),
          });
          settleWaiter(waiter, 'wait-timeout');
        }, queueWaitMaxMs),
      };
      (waiter.timer as { unref?: () => void }).unref?.();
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
        limit,
      });
    });
  }

  function release(toolUseId: string, reason: string): void {
    const entry = running.get(toolUseId);
    if (entry) {
      running.delete(toolUseId);
      log.debug?.('command gate released', {
        toolUseId,
        reason,
        heldMs: now() - entry.admittedAt,
        running: running.size,
        queued: queue.length,
      });
      pump();
      return;
    }
    const waiter = queue.find((w) => w.toolUseId === toolUseId);
    if (waiter && removeWaiter(waiter)) {
      settleWaiter(waiter, 'aborted');
    }
  }

  function releaseSession(sessionId: string, reason: string): void {
    let removed = 0;
    for (const [id, entry] of running) {
      if (entry.sessionId === sessionId) {
        running.delete(id);
        removed += 1;
      }
    }
    const waiters = queue.filter((w) => w.sessionId === sessionId);
    for (const waiter of waiters) {
      if (removeWaiter(waiter)) {
        settleWaiter(waiter, 'aborted');
      }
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
    releaseSession,
    snapshot: () => ({ running: running.size, queued: queue.length }),
  };
}
