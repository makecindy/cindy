import fs from 'node:fs';

const leases = new Map<string, number>();

const deferred = new Map<string, DeferredRemoval>();

const inFlight = new Map<string, Promise<void>>();

interface DeferredRemoval {
  skipIf?: () => boolean;
  onError?: (error: unknown) => void;
}

function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(b) || b.startsWith(a);
}

export function isCachePathLeased(target: string): boolean {
  for (const held of leases.keys()) {
    if (overlaps(held, target)) return true;
  }
  return false;
}

export function retainCachePath(target: string): void {
  leases.set(target, (leases.get(target) ?? 0) + 1);
}

export function releaseCachePath(target: string): void {
  const remaining = (leases.get(target) ?? 0) - 1;
  if (remaining > 0) {
    leases.set(target, remaining);
    return;
  }
  leases.delete(target);
  drainDeferred();
}

export async function withCachePath<T>(
  target: string,
  fn: () => Promise<T>,
): Promise<T> {
  retainCachePath(target);
  try {
    return await fn();
  } finally {
    releaseCachePath(target);
  }
}

export async function removeCachePath(
  target: string,
  options: DeferredRemoval = {},
): Promise<boolean> {
  if (isCachePathLeased(target)) {
    deferred.set(target, options);
    return false;
  }
  deferred.delete(target);
  if (options.skipIf?.()) return false;
  await runRemoval(target, options);
  return true;
}

async function runRemoval(target: string, options: DeferredRemoval): Promise<void> {
  const task = fs.promises
    .rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    .catch((error: unknown) => {
      options.onError?.(error);
    });
  inFlight.set(target, task);
  try {
    await task;
  } finally {
    if (inFlight.get(target) === task) inFlight.delete(target);
  }
}

export async function settleCachePathRemovals(target: string): Promise<void> {
  for (let round = 0; round < 8; round += 1) {
    const pending = [...inFlight]
      .filter(([path]) => overlaps(path, target))
      .map(([, task]) => task);
    if (pending.length === 0) return;
    await Promise.allSettled(pending);
  }
}

function drainDeferred(): void {
  for (const [target, options] of [...deferred]) {
    if (isCachePathLeased(target)) continue;
    deferred.delete(target);
    if (options.skipIf?.()) continue;
    void runRemoval(target, options);
  }
}

export function resetCacheLeasesForTest(): void {
  leases.clear();
  deferred.clear();
  inFlight.clear();
}
