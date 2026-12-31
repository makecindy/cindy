export interface ScopedTtlCache<T> {
  read(scopeKey: string, load: () => T): T;
  invalidate(): void;
}

export function createScopedTtlCache<T>(
  ttlMs: number,
  now: () => number = () => performance.now(),
): ScopedTtlCache<T> {
  let entry: { scopeKey: string; value: T; checkedAt: number } | null = null;
  return {
    read(scopeKey: string, load: () => T): T {
      const current = now();
      if (entry && entry.scopeKey === scopeKey && current - entry.checkedAt < ttlMs) {
        return entry.value;
      }
      const value = load();
      entry = { scopeKey, value, checkedAt: current };
      return value;
    },
    invalidate(): void {
      entry = null;
    },
  };
}
