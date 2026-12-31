export const SAME_TARGET_WINDOW_MS = 1000;
export const TRANSITION_WINDOW_MS = 650;

export interface NavigationLock {
  shouldAllow(key: string): boolean;
  held(): boolean;
  reset(): void;
}

export interface NavigationLockOptions {
  now?: () => number;
  sameTargetWindowMs?: number;
  transitionWindowMs?: number;
}

function defaultNow(): number {
  return globalThis.performance?.now?.() ?? Date.now();
}

export function createNavigationLock(options: NavigationLockOptions = {}): NavigationLock {
  const now = options.now ?? defaultNow;
  const sameTargetWindowMs = options.sameTargetWindowMs ?? SAME_TARGET_WINDOW_MS;
  const transitionWindowMs = options.transitionWindowMs ?? TRANSITION_WINDOW_MS;
  let last: { key: string; at: number } | null = null;
  return {
    shouldAllow(key: string): boolean {
      const at = now();
      if (last) {
        const elapsed = at - last.at;
        if (elapsed < 0) {
          last = { key: last.key, at };
          return false;
        }
        const windowMs = last.key === key ? sameTargetWindowMs : transitionWindowMs;
        if (elapsed < windowMs) return false;
      }
      last = { key, at };
      return true;
    },
    held(): boolean {
      return !!last && now() - last.at < transitionWindowMs;
    },
    reset(): void {
      last = null;
    },
  };
}

export const forwardNavigationLock = createNavigationLock();

export function createRefocusReset(lock: NavigationLock): () => void {
  let mounted = false;
  return () => {
    if (!mounted) {
      mounted = true;
      return;
    }
    lock.reset();
  };
}

export function navigationTargetKey(href: unknown): string {
  if (typeof href === 'string') return href;
  if (href && typeof href === 'object') {
    const { pathname, params } = href as { pathname?: unknown; params?: unknown };
    const path = typeof pathname === 'string' ? pathname : '';
    if (!params || typeof params !== 'object') return path;
    const parts = Object.entries(params as Record<string, unknown>)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${key}=${JSON.stringify(String(value))}`)
      .sort();
    return `${path}?${parts.join('&')}`;
  }
  return String(href);
}
