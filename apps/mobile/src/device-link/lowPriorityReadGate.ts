import { DeviceLinkError, REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';

const LOW_PRIORITY_READ_CHANNELS: ReadonlySet<string> = new Set([
  'git-context:pr-refs:list',
  'git-context:pr-status',
  'git-context:mr-status',
  'maker:remote-resources:manifest',
  'maker:remote-resources:list',
  'maker:schedule:list',
  'maker:schedule:list-sidebar-index-runs',
  'sidebar-settings:get-project-order',
  'sidebar-settings:get-project-auto-icon',
  'sidebar-settings:get-project-icon-image',
]);

export const LOW_PRIORITY_READ_MAX_ACTIVE = 4;
const MAX_QUEUED = 256;
export const LOW_PRIORITY_READ_MAX_WAIT_MS = 15_000;

export function isLowPriorityRead(channel: string, args?: readonly unknown[]): boolean {
  if (LOW_PRIORITY_READ_CHANNELS.has(channel)) return true;
  if (channel === REMOTE_DESKTOP_CHANNEL) {
    const request = args?.[0];
    if (!request || typeof request !== 'object' || Array.isArray(request)) return false;
    return (request as { op?: unknown }).op === 'screens';
  }
  return false;
}

interface QueuedRead {
  key: string | null;
  task: () => Promise<unknown>;
  enqueuedAt: number;
  expiry: ReturnType<typeof setTimeout> | undefined;
  waiters: { resolve(value: unknown): void; reject(reason: unknown): void }[];
}

export interface LowPriorityReadGate {
  beginTaskRecovery(): void;
  dispose(): void;
  run<T>(key: string | null, task: () => Promise<T>): Promise<T>;
}

export function createLowPriorityReadGate(
  maxActive = LOW_PRIORITY_READ_MAX_ACTIVE,
  maxWaitMs = LOW_PRIORITY_READ_MAX_WAIT_MS,
  now: () => number = Date.now,
): LowPriorityReadGate {
  const queue: QueuedRead[] = [];
  const queuedByKey = new Map<string, QueuedRead>();
  let active = 0;
  let disposed = false;
  const closedError = () => new DeviceLinkError('NOT_CONNECTED', 'read owner changed');
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;

  const expiredError = () => new DeviceLinkError('BACKPRESSURE', 'low-priority read waited too long for a slot');
  const leaveQueue = (read: QueuedRead) => {
    clearTimeout(read.expiry);
    if (read.key !== null && queuedByKey.get(read.key) === read) queuedByKey.delete(read.key);
  };
  const expire = (read: QueuedRead) => {
    const index = queue.indexOf(read);
    if (index >= 0) queue.splice(index, 1);
    leaveQueue(read);
    for (const waiter of read.waiters) waiter.reject(expiredError());
  };

  const drain = () => {
    while (active < (recoveryTimer === undefined ? maxActive : 1) && queue.length > 0) {
      const read = queue.shift()!;
      leaveQueue(read);
      if (now() - read.enqueuedAt >= maxWaitMs) {
        for (const waiter of read.waiters) waiter.reject(expiredError());
        continue;
      }
      active += 1;
      void Promise.resolve()
        .then(() => {
          if (disposed) throw closedError();
          return read.task();
        })
        .then(
          (value) => { for (const waiter of read.waiters) waiter.resolve(value); },
          (error: unknown) => { for (const waiter of read.waiters) waiter.reject(error); },
        )
        .finally(() => {
          active -= 1;
          drain();
        });
    }
  };

  return {
    dispose() {
      disposed = true;
      clearTimeout(recoveryTimer);
      recoveryTimer = undefined;
      for (const read of queue.splice(0)) {
        leaveQueue(read);
        for (const waiter of read.waiters) waiter.reject(closedError());
      }
    },
    beginTaskRecovery() {
      if (disposed || recoveryTimer !== undefined || maxActive <= 1) return;
      recoveryTimer = setTimeout(() => {
        recoveryTimer = undefined;
        drain();
      }, 2_000);
    },
    run<T>(key: string | null, task: () => Promise<T>): Promise<T> {
      if (disposed) return Promise.reject(closedError());
      return new Promise<T>((resolve, reject) => {
        const waiter = { resolve: resolve as (value: unknown) => void, reject };
        const joined = key === null ? undefined : queuedByKey.get(key);
        if (joined) {
          joined.waiters.push(waiter);
          return;
        }
        if (queue.length >= MAX_QUEUED) {
          reject(new DeviceLinkError('BACKPRESSURE', 'too many low-priority reads queued'));
          return;
        }
        const read: QueuedRead = { key, task, enqueuedAt: now(), expiry: undefined, waiters: [waiter] };
        read.expiry = setTimeout(() => expire(read), maxWaitMs);
        queue.push(read);
        if (key !== null) queuedByKey.set(key, read);
        drain();
      });
    },
  };
}
