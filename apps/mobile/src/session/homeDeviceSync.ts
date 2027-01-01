import type { SessionsSubscriptionOutcome } from '@/device-link/sessionsSubscriptionOutcome';

export const HOME_DEVICE_SYNC_CONCURRENCY = 6;

export interface HomeDeviceSyncCandidate {
  canOpen: boolean;
  deviceId: string;
}

type HomeDeviceSyncTask<T> = {
  run: () => Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

export class HomeDeviceSyncLimiter {
  private readonly maxConcurrent: number;
  private readonly foregroundQueue: HomeDeviceSyncTask<unknown>[] = [];
  private readonly backgroundQueue: HomeDeviceSyncTask<unknown>[] = [];
  private active = 0;

  constructor(maxConcurrent: number = HOME_DEVICE_SYNC_CONCURRENCY) {
    this.maxConcurrent = normalizeConcurrency(maxConcurrent);
  }

  run<T>(
    task: () => Promise<T>,
    priority: 'foreground' | 'background' = 'background',
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const queued: HomeDeviceSyncTask<T> = { run: task, resolve, reject };
      const queue = priority === 'foreground' ? this.foregroundQueue : this.backgroundQueue;
      queue.push(queued as HomeDeviceSyncTask<unknown>);
      this.drain();
    });
  }

  private drain(): void {
    while (this.active < this.maxConcurrent) {
      const task = this.foregroundQueue.shift() ?? this.backgroundQueue.shift();
      if (!task) return;
      this.active += 1;
      let promise: Promise<unknown>;
      try {
        promise = task.run();
      } catch (error) {
        this.active -= 1;
        task.reject(error);
        continue;
      }
      void promise.then(task.resolve, task.reject).finally(() => {
        this.active -= 1;
        this.drain();
      });
    }
  }
}

export type HomeDeviceConnectionState = 'idle' | 'syncing' | 'failed' | 'appNotRunning';

export function isHomeDeviceSyncFailed(state: HomeDeviceConnectionState | undefined): boolean {
  return state === 'failed' || state === 'appNotRunning';
}

export function updateHomeDeviceConnectionState(
  current: Record<string, HomeDeviceConnectionState>,
  deviceId: string,
  state: HomeDeviceConnectionState,
): Record<string, HomeDeviceConnectionState> {
  if (state === 'idle') {
    if (!(deviceId in current)) return current;
    const { [deviceId]: _removed, ...next } = current;
    return next;
  }
  if (current[deviceId] === state) return current;
  return { ...current, [deviceId]: state };
}

export function applySessionsSubscriptionOutcome(
  states: Record<string, HomeDeviceConnectionState>,
  deviceId: string,
  outcome: SessionsSubscriptionOutcome,
): Record<string, HomeDeviceConnectionState> {
  const state = states[deviceId];
  if (outcome === 'acknowledged') return state === 'appNotRunning' ? { ...states, [deviceId]: 'failed' } : states;
  return state === 'syncing' || state === 'appNotRunning' ? states : { ...states, [deviceId]: 'appNotRunning' };
}

export function resolveHomeDeviceSyncIds(
  devices: readonly HomeDeviceSyncCandidate[],
  selectedDeviceId: string | null,
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const device of devices) {
    if (!device.canOpen || !device.deviceId || seen.has(device.deviceId)) continue;
    if (selectedDeviceId && device.deviceId !== selectedDeviceId) continue;
    seen.add(device.deviceId);
    ids.push(device.deviceId);
  }
  return ids;
}

export interface HomeDeviceSyncScopeDiff {
  acquire: string[];
  release: string[];
}

export function diffHomeDeviceSyncScope(
  current: ReadonlySet<string>,
  desired: readonly string[],
): HomeDeviceSyncScopeDiff {
  const desiredSet = new Set(desired);
  return {
    acquire: desired.filter((deviceId) => !current.has(deviceId)),
    release: [...current].filter((deviceId) => !desiredSet.has(deviceId)),
  };
}

export async function runHomeDeviceSyncBatch<T, R>(
  items: readonly T[],
  run: (item: T, index: number) => Promise<R>,
  maxConcurrent: number = HOME_DEVICE_SYNC_CONCURRENCY,
  { stopOnError = false }: { stopOnError?: boolean } = {},
): Promise<R[]> {
  if (items.length === 0) return [];
  const normalizedMaxConcurrent = normalizeConcurrency(maxConcurrent);
  const concurrency = Math.min(normalizedMaxConcurrent, items.length);
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let firstError: unknown;
  let failed = false;

  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (nextIndex < items.length && (!stopOnError || !failed)) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = await run(items[index], index);
      } catch (error) {
        if (stopOnError) {
          failed = true;
          throw error;
        }
        if (!failed) firstError = error;
        failed = true;
      }
    }
  }));
  if (failed) throw firstError;
  return results;
}

function normalizeConcurrency(value: number): number {
  return Number.isFinite(value)
    ? Math.max(1, Math.floor(value))
    : HOME_DEVICE_SYNC_CONCURRENCY;
}

export async function readHomeSessionList<T extends { id: string; updatedAt?: string }>(
  status: 'active' | 'archived' | 'all',
  read: (status: 'active' | 'archived' | 'all') => Promise<T[]>,
): Promise<T[]> {
  if (status !== 'all') return read(status);
  const [activeRows, archivedRows] = await Promise.all([read('active'), read('archived')]);
  const byId = new Map<string, T>();
  for (const rows of [activeRows, archivedRows]) {
    for (const row of Array.isArray(rows) ? rows : []) byId.set(row.id, row);
  }
  return [...byId.values()].sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
}

export const HOME_HYDRATE_MUTATION_RERUN_DELAYS_MS = [600, 1500, 3000] as const;

export interface HomeHydrateRerunTracker {
  onExternalStart(deviceId: string): void;
  onSettled(deviceId: string): void;
  scheduleMutationRerun(deviceId: string, run: () => void): boolean;
  cancel(deviceId: string): void;
  cancelAll(): void;
}

export function createHomeHydrateRerunTracker(
  delaysMs: readonly number[] = HOME_HYDRATE_MUTATION_RERUN_DELAYS_MS,
): HomeHydrateRerunTracker {
  const attempts = new Map<string, number>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const clearTimer = (deviceId: string) => {
    const timer = timers.get(deviceId);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(deviceId);
    }
  };

  return {
    onExternalStart(deviceId) {
      clearTimer(deviceId);
      attempts.delete(deviceId);
    },
    onSettled(deviceId) {
      clearTimer(deviceId);
      attempts.delete(deviceId);
    },
    scheduleMutationRerun(deviceId, run) {
      clearTimer(deviceId);
      const attempt = attempts.get(deviceId) ?? 0;
      if (attempt >= delaysMs.length) {
        attempts.delete(deviceId);
        return false;
      }
      attempts.set(deviceId, attempt + 1);
      const timer = setTimeout(() => {
        if (timers.get(deviceId) === timer) timers.delete(deviceId);
        run();
      }, delaysMs[attempt]);
      timers.set(deviceId, timer);
      return true;
    },
    cancel(deviceId) {
      clearTimer(deviceId);
      attempts.delete(deviceId);
    },
    cancelAll() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      attempts.clear();
    },
  };
}
