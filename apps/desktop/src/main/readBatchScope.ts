type BatchCache = Map<symbol, unknown>;

let activeBatch: BatchCache | undefined;

export function isInSyncReadBatch(): boolean {
  return activeBatch !== undefined;
}

export function withSyncReadBatch<T>(fn: () => T): T {
  if (activeBatch) return fn();
  activeBatch = new Map();
  try {
    return fn();
  } finally {
    activeBatch = undefined;
  }
}

export function readInSyncBatch<T>(key: symbol, load: () => T): T {
  if (!activeBatch) return load();
  if (activeBatch.has(key)) return activeBatch.get(key) as T;
  const value = load();
  activeBatch.set(key, value);
  return value;
}

export function invalidateSyncBatchKey(key: symbol): void {
  activeBatch?.delete(key);
}
