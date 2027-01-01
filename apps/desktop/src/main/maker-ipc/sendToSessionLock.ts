import { createLogger } from '../logger.js';
import { AsyncLocalStorage } from 'node:async_hooks';

const log = createLogger('maker-ipc:send-to-session-lock');

interface HeldLockRecord {
  entry: Promise<unknown>;
  active: boolean;
  setStage?: (stage: string) => void;
  release(): void;
}

const heldLockKeys = new AsyncLocalStorage<ReadonlyMap<string, HeldLockRecord>>();

export const sendToSessionLocks = new Map<string, Promise<unknown>>();

const restarts = new Map<string, { token: symbol; acquired: boolean }>();
const lockWaiters = new Map<string, Set<(error: Error) => void>>();

export class SessionRestartInProgressError extends Error {
  override readonly name = 'SessionRestartInProgressError';
}

export function assertSessionNotRestarting(sessionId: string, token?: symbol): void {
  const restart = restarts.get(sessionId);
  if (restart && restart.token !== token) {
    throw new SessionRestartInProgressError(
      'Session restart is still in progress; retry after the previous runtime closes',
    );
  }
}

export async function waitForSendToSessionLock(
  sessionId: string,
  previous: Promise<unknown> | undefined,
  token?: symbol,
  signal?: AbortSignal,
): Promise<void> {
  assertSessionNotRestarting(sessionId, token);
  signal?.throwIfAborted();
  const waiters = lockWaiters.get(sessionId) ?? new Set<(error: Error) => void>();
  lockWaiters.set(sessionId, waiters);
  let rejectWait!: (error: Error) => void;
  const interrupted = new Promise<never>((_, reject) => {
    rejectWait = reject;
  });
  waiters.add(rejectWait);
  const onAbort = () => rejectWait(signal!.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await Promise.race([Promise.resolve(previous).catch(() => undefined), interrupted]);
    signal?.throwIfAborted();
    assertSessionNotRestarting(sessionId, token);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    waiters.delete(rejectWait);
    if (waiters.size === 0 && lockWaiters.get(sessionId) === waiters) lockWaiters.delete(sessionId);
  }
}

export async function withSessionRestartLock<T>(
  sessionId: string,
  task: () => Promise<T>,
): Promise<T> {
  assertSessionNotRestarting(sessionId);
  const restart = { token: Symbol(sessionId), acquired: false };
  restarts.set(sessionId, restart);
  for (const reject of lockWaiters.get(sessionId) ?? []) {
    reject(new SessionRestartInProgressError('Session restart is in progress'));
  }
  let release: (() => void) | undefined;
  try {
    release = await acquireSendToSessionLock(sessionId, restart.token);
    restart.acquired = true;
    return await task();
  } finally {
    restarts.delete(sessionId);
    release?.();
  }
}

const SEND_LOCK_WARN_MS = 30_000;
const SEND_LOCK_BAIL_MS = 5 * 60_000;
export const COMPACT_SESSION_LOCK_STAGE = 'compact-session';
export const COMPACT_SESSION_LOCK_BAIL_MS = 11 * 60_000;

export function hasSendToSessionLock(sessionId: string): boolean {
  return sendToSessionLocks.has(sessionId);
}

function installSendToSessionLockEntry(
  sessionId: string,
  run: Promise<unknown>,
  getStage?: () => string | undefined,
): Promise<unknown> {
  const previous = sendToSessionLocks.get(sessionId);
  let bail!: () => void;
  const bailGate = new Promise<void>((resolve) => {
    bail = resolve;
  });
  let settled = false;
  let warnTimer: ReturnType<typeof setTimeout> | undefined;
  let bailTimer: ReturnType<typeof setTimeout> | undefined;
  void Promise.resolve(previous)
    .catch(() => undefined)
    .then(() => {
      if (settled) return;
      warnTimer = setTimeout(() => {
        log.warn('sendToSession lock still held after expected budget', {
          sessionId,
          heldMs: SEND_LOCK_WARN_MS,
          stage: getStage?.() ?? 'unknown',
        });
      }, SEND_LOCK_WARN_MS);
      warnTimer.unref?.();
      const scheduleBailTimer = (delayMs: number, elapsedMs: number): void => {
        bailTimer = setTimeout(() => {
          if (settled || restarts.get(sessionId)?.acquired) return;
          const stage = getStage?.() ?? 'unknown';
          const bailBudgetMs = stage === COMPACT_SESSION_LOCK_STAGE
            ? COMPACT_SESSION_LOCK_BAIL_MS
            : SEND_LOCK_BAIL_MS;
          if (elapsedMs < bailBudgetMs) {
            scheduleBailTimer(bailBudgetMs - elapsedMs, bailBudgetMs);
            return;
          }
          log.warn(
            'sendToSession lock bailed out; later senders proceed while the stuck holder finishes',
            {
              sessionId,
              heldMs: elapsedMs,
              stage,
            },
          );
          bail();
        }, delayMs);
        bailTimer.unref?.();
      };
      scheduleBailTimer(SEND_LOCK_BAIL_MS, SEND_LOCK_BAIL_MS);
    });
  const entry = Promise.race([
    Promise.all([Promise.resolve(previous).catch(() => undefined), run.catch(() => undefined)]),
    bailGate,
  ]);
  void entry.finally(() => {
    settled = true;
    clearTimeout(warnTimer);
    clearTimeout(bailTimer);
    if (sendToSessionLocks.get(sessionId) === entry) {
      sendToSessionLocks.delete(sessionId);
    }
  });
  sendToSessionLocks.set(sessionId, entry);
  return entry;
}

async function acquireSendToSessionLockEntry(
  sessionId: string,
  restartToken?: symbol,
  getStage?: () => string | undefined,
  signal?: AbortSignal,
): Promise<{ release: () => void; entry: Promise<unknown> }> {
  assertSessionNotRestarting(sessionId, restartToken);
  signal?.throwIfAborted();
  const previous = sendToSessionLocks.get(sessionId);
  const waitPrevious = previous ? previous.catch(() => undefined) : Promise.resolve();
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const run = waitPrevious.then(() => gate);
  const entry = installSendToSessionLockEntry(sessionId, run, getStage);
  try {
    await waitForSendToSessionLock(sessionId, previous, restartToken, signal);
  } catch (error) {
    releaseGate();
    throw error;
  }
  let released = false;
  return {
    entry,
    release: () => {
      if (released) return;
      released = true;
      releaseGate();
    },
  };
}

export async function acquireSendToSessionLock(
  sessionId: string,
  restartToken?: symbol,
  getStage?: () => string | undefined,
  signal?: AbortSignal,
): Promise<() => void> {
  const { release } = await acquireSendToSessionLockEntry(sessionId, restartToken, getStage, signal);
  return release;
}

export function isSendToSessionLockHeldByCurrentCall(sessionId: string): boolean {
  return heldLockKeys.getStore()?.get(sessionId)?.active === true;
}

export function setSendToSessionLockStage(sessionId: string, stage: string): void {
  const record = heldLockKeys.getStore()?.get(sessionId);
  if (record?.active) record.setStage?.(stage);
}

export async function withSendToSessionLock<T>(
  sessionId: string,
  task: () => Promise<T>,
  getStage?: () => string | undefined,
  signal?: AbortSignal,
  onReleased?: () => void,
): Promise<T> {
  signal?.throwIfAborted();
  const held = heldLockKeys.getStore()?.get(sessionId);
  if (held?.active) {
    assertSessionNotRestarting(sessionId);
    if (onReleased) {
      void held.entry.then(() => { onReleased(); });
    }
    return task();
  }
  let dynamicStage: string | undefined;
  const { release, entry } = await acquireSendToSessionLockEntry(
    sessionId,
    undefined,
    () => dynamicStage ?? getStage?.(),
    signal,
  );
  const record: HeldLockRecord = {
    entry,
    active: true,
    setStage: (stage) => {
      dynamicStage = stage;
    },
    release,
  };
  void entry.then(() => {
    record.active = false;
  }, () => {
    record.active = false;
  });
  const nextHeld = new Map(heldLockKeys.getStore() ?? []);
  nextHeld.set(sessionId, record);
  try {
    signal?.throwIfAborted();
    return await heldLockKeys.run(nextHeld, task);
  } finally {
    record.active = false;
    release();
    if (onReleased) {
      await entry;
      onReleased();
    }
  }
}

export function withSendToSessionLockAndWake<T>(
  sessionId: string,
  task: () => Promise<T>,
  onReleased: () => void,
  getStage?: () => string | undefined,
  signal?: AbortSignal,
): Promise<T> {
  return withSendToSessionLock(sessionId, task, getStage, signal, onReleased);
}

export async function handOffSendToSessionLock<T>(
  sessionId: string,
  retry: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  const held = heldLockKeys.getStore()?.get(sessionId);
  signal.throwIfAborted();
  if (!held?.active) throw new SessionRestartInProgressError('The rejected send no longer owns the task lock');
  held.active = false;
  held.release();
  return withSendToSessionLock(sessionId, retry, () => 'retry-undispatched-input', signal);
}

export function trackSendToSessionLockRun<T>(
  sessionId: string,
  run: Promise<T>,
  getStage?: () => string | undefined,
): Promise<T> {
  installSendToSessionLockEntry(sessionId, run as Promise<unknown>, getStage);
  return run;
}

const rewindGenerations = new Map<string, number>();
export function getSessionRewindGeneration(sessionId: string): number {
  return rewindGenerations.get(sessionId) ?? 0;
}
export function advanceSessionRewindGeneration(sessionId: string): void {
  rewindGenerations.set(sessionId, getSessionRewindGeneration(sessionId) + 1);
}
