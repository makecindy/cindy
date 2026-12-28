import {
  DeviceLinkError,
  isSubscriptionAccountsRead,
  normalizeRemoteListingArgsKey,
  REMOTE_DESKTOP_CHANNEL,
} from '@cindy/device-link';

const LOW_PRIORITY_READ_CHANNELS: ReadonlySet<string> = new Set([
  'git-context:pr-refs:list',
  'git-context:pr-refs:list-all',
  'git-context:pr-status',
  'git-context:mr-status',
  'maker:remote-resources:manifest',
  'maker:remote-resources:list',
  'maker:get-capabilities',
  'maker:agent:status',
  'maker:list-plugin-engines',
  'maker:schedule:list',
  'maker:schedule:list-sidebar-index-runs',
  'sidebar-settings:get-project-order',
  'sidebar-settings:get-project-auto-icon',
  'sidebar-settings:get-project-icon-image',
  'maker:bot-delegations:list',
  'maker:side-chat:list:v1',
  'maker:goal:get-status',
  'maker:get-session-agent-switch-intent',
  'maker:provider-share:received-catalogs',
  'worktree:restore-status',
]);

export const LOW_PRIORITY_READ_MAX_ACTIVE = 4;
const MAX_QUEUED = 256;
export const LOW_PRIORITY_READ_MAX_WAIT_MS = 15_000;
const MAX_HOLD_MS = 13_500;
const FOCUS_WINDOW_MS = 2_000;
const PENDING_TASK_HOLD_MS = 40_000;
const FIRST_REPLY_WAIT_MS = 4_000;
const BATCH_WINDOW_MS = 120;
const MULTI_PEER_GRACE_MS = 1_500;
const PEER_PROGRESS_MS = 750;
const RAMP_STEP_MS = 250;

const BULK_CHANNELS = new Set([
  'git-context:pr-refs:list-all',
  'maker:remote-resources:list',
  'maker:provider:list',
  'maker:get-capabilities',
  'maker:subscription-accounts',
  'maker:agent:status',
  'maker:list-plugin-engines',
  'maker:model-catalog:read',
]);

interface ReadSource {
  deviceId: string;
  channel: string;
}

interface TaskFocus {
  deviceId: string;
  until: number;
  isCurrent: () => boolean;
  isOpening?: () => boolean;
  pageSync?: boolean;
  pendingReads: number;
  served?: boolean;
  other?: { id: string; at: number };
}

function isCatalog(source: ReadSource): boolean {
  return source.channel === 'maker:provider:list'
    || source.channel === 'maker:get-capabilities'
    || source.channel === 'maker:list-plugin-engines'
    || source.channel === 'maker:model-catalog:read';
}

export function isLowPriorityRead(channel: string, args?: readonly unknown[]): boolean {
  if (LOW_PRIORITY_READ_CHANNELS.has(channel)) return true;
  if (channel === 'maker:provider:list' || channel === 'maker:model-catalog:read') {
    return normalizeRemoteListingArgsKey(channel, args) !== null;
  }
  if (channel === 'maker:subscription-accounts') {
    return isSubscriptionAccountsRead(args);
  }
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
  expiresAt: number;
  bulk?: ReadSource;
  expiry: ReturnType<typeof setTimeout> | undefined;
  waiters: { resolve(value: unknown): void; reject(reason: unknown): void }[];
}

export type LatestReadHandle = ((success?: boolean) => void) & { sending(): void; failed(): void };

interface ReadProtectionSummary {
  trigger: 'foreground' | 'cellular' | 'focus' | 'task-sync';
  heldReads: number;
  durationMs: number;
  releasedBy: 'latest' | 'inactive' | 'idle' | 'deadline' | 'disposed';
}

export interface LowPriorityReadGate {
  beginTaskSync(deviceId: string, isCurrent: () => boolean): LatestReadHandle | undefined;
  beginTaskRecovery(): void;
  beginCellularRecovery(hasFocusedTask: () => boolean): void;
  noteTaskFocus(deviceId: string, isCurrent: () => boolean, isOpening: () => boolean): void;
  notePeerPush(deviceId: string): void;
  captureLatestRead(): LatestReadHandle | undefined;
  dispose(): void;
  run<T>(key: string | null, task: () => Promise<T>, source?: ReadSource): Promise<T>;
}

export function createLowPriorityReadGate(
  maxActive = LOW_PRIORITY_READ_MAX_ACTIVE,
  waitLimitMs?: number,
  now: () => number = Date.now,
  onProtectionEnd?: (summary: ReadProtectionSummary) => void,
): LowPriorityReadGate {
  const maxWaitMs = waitLimitMs ?? LOW_PRIORITY_READ_MAX_WAIT_MS;
  const bulkWaitMs = waitLimitMs ?? LOW_PRIORITY_READ_MAX_WAIT_MS + FOCUS_WINDOW_MS;
  const queue: QueuedRead[] = [];
  const queuedByKey = new Map<string, QueuedRead>();
  let active = 0;
  let disposed = false;
  const closedError = () => new DeviceLinkError('NOT_CONNECTED', 'read owner changed');
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let limit = maxActive;
  let hold: {
    until: number;
    isCurrent: () => boolean;
    check: () => void;
    cellular: boolean;
    releasing?: boolean;
    borrowed?: boolean;
    extended?: boolean;
  } | undefined;
  let focus: TaskFocus | undefined;
  let batchTimer: ReturnType<typeof setTimeout> | undefined;
  let leading: QueuedRead | undefined;
  let pacedUntil = 0;
  let collecting: QueuedRead | undefined;
  let lastPush = -Infinity;
  let protection: { trigger: ReadProtectionSummary['trigger']; heldReads: number; startedAt: number } | undefined;
  const startProtection = (trigger: ReadProtectionSummary['trigger']) => {
    protection ??= { trigger, startedAt: now(), heldReads: queue.length };
  };
  const endProtection = (releasedBy: ReadProtectionSummary['releasedBy']) => {
    if (!protection) return;
    const { trigger, startedAt, heldReads } = protection;
    protection = undefined;
    onProtectionEnd?.({ trigger, heldReads, durationMs: Math.max(0, now() - startedAt), releasedBy });
  };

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

  const extendForPendingTask = (read: QueuedRead, until: number) => {
    if (read.expiresAt <= now() || read.expiresAt >= until + FOCUS_WINDOW_MS) return;
    clearTimeout(read.expiry);
    read.expiresAt = until + FOCUS_WINDOW_MS;
    read.expiry = setTimeout(() => expire(read), read.expiresAt - now());
  };

  const clearBatch = () => {
    leading = undefined;
    pacedUntil = 0;
    collecting = undefined;
    clearTimeout(batchTimer);
    batchTimer = undefined;
  };
  const dispatch = (read: QueuedRead) => {
    leaveQueue(read);
    if (now() >= read.expiresAt) {
      for (const waiter of read.waiters) waiter.reject(expiredError());
      return;
    }
    active += 1;
    if (read.bulk && pacedUntil > now()) {
      leading = read;
      batchTimer = setTimeout(() => {
        clearBatch();
        drain();
      }, Math.min(FIRST_REPLY_WAIT_MS, pacedUntil - now()));
    }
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
        if (read === leading) {
          clearTimeout(batchTimer);
          batchTimer = undefined;
          leading = undefined;
          if (!queue.some(item => item.bulk)) pacedUntil = 0;
        }
        drain();
      });
  };

  const drain = () => {
    const onlySmall = hold?.extended && !limit;
    while (active < (onlySmall ? maxActive : limit) && queue.length > 0) {
      const index = onlySmall || collecting || batchTimer !== undefined ? queue.findIndex(read => !read.bulk) : 0;
      if (index < 0) return;
      dispatch(queue.splice(index, 1)[0]!);
    }
  };

  const ramp = () => {
    if (disposed) return;
    limit = Math.min(limit + 1, maxActive);
    recoveryTimer = limit < maxActive ? setTimeout(ramp, RAMP_STEP_MS) : undefined;
    if (limit === maxActive) hold = undefined;
    drain();
  };

  const pendingWork = (task: TaskFocus) => task.pageSync
    ? now() < task.until : task.isOpening?.() || task.pendingReads > 0;
  const waitingForTask = () => !!focus && focus.isCurrent() && (now() < focus.until || pendingWork(focus));
  const clearExpiredSync = () => {
    if (focus?.pageSync && (!focus.isCurrent() || now() >= focus.until)) focus = undefined;
  };
  const resume = (reason: ReadProtectionSummary['releasedBy']) => {
    clearExpiredSync();
    endProtection(reason);
    ramp();
  };
  const protect = (isCurrent: () => boolean, cellular: boolean) => {
    if (disposed) return;
    clearExpiredSync();
    const trigger = cellular ? 'cellular' : focus?.pageSync ? 'task-sync' : 'focus';
    if (hold) {
      if (cellular && (!hold.cellular || focus?.pageSync)) hold = { ...hold, cellular: true, isCurrent };
      const remaining = hold.until - now();
      if ((hold.releasing || limit > 0) && remaining > 0 && (focus?.isCurrent() || cellular)) {
        clearTimeout(recoveryTimer);
        startProtection(trigger);
        hold.releasing = false;
        limit = 0;
        recoveryTimer = setTimeout(hold.check, Math.min(remaining, FOCUS_WINDOW_MS));
      }
      return;
    }
    const earliestExpiry = queue.reduce((earliest, read) => Math.min(earliest, read.expiresAt), Infinity);
    const reserve = Math.min(Math.ceil(maxWaitMs / 10), (Math.min(queue.length, maxActive) + 1) * RAMP_STEP_MS);
    const pendingUntil = Math.min(now() + PENDING_TASK_HOLD_MS, focus?.pageSync ? focus.until : Infinity);
    const holdMs = Math.min(MAX_HOLD_MS, Math.floor(maxWaitMs * 0.9), earliestExpiry - now() - reserve, pendingUntil - now());
    if (holdMs <= 0) return;
    clearBatch();
    clearTimeout(recoveryTimer);
    startProtection(trigger);
    let lastPending = -Infinity;
    limit = 0;
    const check = () => {
      if (!hold) return;
      const current = focus?.isCurrent() === true;
      const pending = !!focus && current && pendingWork(focus);
      if (pending) lastPending = now();
      const betweenAttempts = hold.extended && !hold.cellular && !focus?.pageSync && current && now() - lastPending < FOCUS_WINDOW_MS;
      const waiting = focus?.pageSync ? pending : hold.isCurrent() && (!hold.extended || pending);
      if (!waiting && !betweenAttempts) {
        resume(now() >= hold.until ? 'deadline' : current ? 'idle' : 'inactive');
        return;
      }
      if (now() >= hold.until && !hold.extended && waitLimitMs === undefined && pending && now() < pendingUntil) {
        hold.extended = true;
        hold.until = pendingUntil;
        for (const read of queue) {
          if (read.bulk) extendForPendingTask(read, pendingUntil);
        }
        drain();
      }
      const remaining = hold.until - now();
      if (remaining <= 0) resume('deadline');
      else recoveryTimer = setTimeout(check, Math.min(remaining, 1_000));
    };
    hold = { until: now() + holdMs, isCurrent, cellular, check };
    recoveryTimer = setTimeout(check, Math.min(holdMs, FOCUS_WINDOW_MS));
  };

  const protectFocus = () => {
    if (!waitingForTask()) return;
    const protectSameDevice = focus?.pageSync === true || focus?.isOpening?.() === true;
    if (queue.some(read => read.bulk && (protectSameDevice || read.bulk.deviceId !== focus?.deviceId))) {
      protect(waitingForTask, false);
    }
  };

  const collectBatch = () => {
    batchTimer = undefined;
    collecting = undefined;
    const first = queue[0];
    if (!first?.bulk || !queue.some(read => read.bulk && read.bulk.deviceId !== first.bulk?.deviceId)) {
      drain();
      return;
    }
    const graceMs = now() - lastPush < FOCUS_WINDOW_MS ? RAMP_STEP_MS : MULTI_PEER_GRACE_MS;
    const grace = Math.min(graceMs, Math.floor(maxWaitMs / 4)) - (now() - first.enqueuedAt);
    if (grace <= 0) {
      drain();
      return;
    }
    batchTimer = setTimeout(() => {
      batchTimer = undefined;
      const rank = (read: QueuedRead) => !read.bulk ? 0 : isCatalog(read.bulk) ? 1
        : read.bulk.channel === 'maker:remote-resources:list' ? 2 : 3;
      queue.sort((a, b) => rank(a) - rank(b));
      pacedUntil = now() + Math.floor(maxWaitMs / 2);
      drain();
    }, grace);
  };

  const trackLatestRead = () => {
    let window = hold;
    const opened = focus;
    if (!window && !opened) return;
    if (opened) opened.pendingReads += 1;
    let settled = false;
    const finish = (success = true, errored = false) => {
      if (settled) return;
      settled = true;
      const superseded = !!hold && hold !== window && (hold.cellular || !opened);
      if (opened) {
        opened.pendingReads -= 1;
        opened.served ||= success && !superseded;
      }
      if (focus !== opened || (opened && !opened.isCurrent())) return;
      const failedSync = !!opened?.pageSync && errored && opened.pendingReads === 0;
      if (opened ? opened.pendingReads > 0 || (!opened.served && !failedSync) : !success) return;
      if (superseded) return;
      if (failedSync && hold?.cellular) return;
      focus = undefined;
      if (!hold || limit !== 0) return;
      clearTimeout(recoveryTimer);
      hold.releasing = true;
      recoveryTimer = setTimeout(() => resume(failedSync ? 'idle' : 'latest'), Math.max(0, Math.min(RAMP_STEP_MS, hold.until - now())));
    };
    finish.sending = () => { window = hold; };
    finish.failed = () => finish(false, true);
    return finish;
  };

  return {
    dispose() {
      disposed = true;
      endProtection('disposed');
      clearTimeout(recoveryTimer);
      recoveryTimer = undefined;
      clearBatch();
      hold = undefined;
      focus = undefined;
      for (const read of queue.splice(0)) {
        leaveQueue(read);
        for (const waiter of read.waiters) waiter.reject(closedError());
      }
    },
    beginTaskRecovery() {
      if (disposed || recoveryTimer !== undefined) return;
      startProtection('foreground');
      clearBatch();
      limit = 0;
      recoveryTimer = setTimeout(() => {
        recoveryTimer = undefined;
        limit = maxActive;
        endProtection('deadline');
        drain();
      }, Math.min(2_000, Math.floor(maxWaitMs / 2)));
    },
    beginCellularRecovery(hasFocusedTask) {
      protect(hasFocusedTask, true);
    },
    noteTaskFocus(deviceId, isCurrent, isOpening) {
      if (disposed) return;
      clearExpiredSync();
      if (focus?.pageSync && focus.deviceId === deviceId) return;
      const until = now() + FOCUS_WINDOW_MS;
      if (focus && focus.deviceId === deviceId && focus.isCurrent()) {
        focus.until = until;
        focus.isCurrent = isCurrent;
        focus.isOpening = isOpening;
        focus.other = undefined;
        if (focus.pendingReads === 0) focus.served = false;
      } else {
        focus = { deviceId, until, isCurrent, isOpening, pendingReads: 0 };
      }
      protectFocus();
    },
    notePeerPush(deviceId) {
      lastPush = now();
      if (!hold || hold.cellular || hold.borrowed || !focus || focus.pageSync || limit !== 0) return;
      if (deviceId === focus.deviceId) {
        focus.other = undefined;
        return;
      }
      if (!focus.other || focus.other.id !== deviceId) {
        focus.other = { id: deviceId, at: now() };
      } else if (now() - focus.other.at >= PEER_PROGRESS_MS && active === 0) {
        const index = queue.findIndex(read => read.bulk?.deviceId === deviceId);
        if (index < 0) return;
        hold.borrowed = true;
        dispatch(queue.splice(index, 1)[0]!);
      }
    },
    beginTaskSync(deviceId, isCurrent) {
      if (disposed || !isCurrent()) return;
      focus = { deviceId, isCurrent, pageSync: true, until: now() + PENDING_TASK_HOLD_MS, pendingReads: 0 };
      protectFocus();
      return trackLatestRead();
    },
    captureLatestRead() {
      clearExpiredSync();
      if (focus?.pageSync) return;
      return trackLatestRead();
    },
    run<T>(key: string | null, task: () => Promise<T>, source?: ReadSource): Promise<T> {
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
        const bulk = source && BULK_CHANNELS.has(source.channel) ? source : undefined;
        const enqueuedAt = now();
        const waitMs = bulk ? bulkWaitMs : maxWaitMs;
        const read: QueuedRead = { key, task, bulk, enqueuedAt, expiresAt: enqueuedAt + waitMs, expiry: undefined, waiters: [waiter] };
        read.expiry = setTimeout(() => expire(read), waitMs);
        if (protection && (!hold?.extended || bulk)) protection.heldReads += 1;
        queue.push(read);
        if (key !== null) queuedByKey.set(key, read);
        if (bulk) {
          if (hold?.extended && !limit) extendForPendingTask(read, hold.until);
          protectFocus();
          if (!hold && recoveryTimer === undefined && batchTimer === undefined && !active && queue.length === 1) {
            if (isCatalog(bulk)) {
              collecting = read;
              void Promise.resolve().then(() => { if (collecting === read) collectBatch(); });
            } else {
              batchTimer = setTimeout(collectBatch, Math.min(BATCH_WINDOW_MS, Math.floor(maxWaitMs / 8)));
            }
          }
        }
        drain();
      });
    },
  };
}
