import { createLogger } from '@/lib/logger';
import { RSB_PREFERRED_WIDTH_KEY_PREFIX } from '@/lib/sessionLayoutPrefs';

export type RightTabsWidthScope = 'default' | 'partner' | 'group';

type ScopedWidthBucket = Exclude<RightTabsWidthScope, 'default'>;

const log = createLogger('layout.rightTabsWidthPrefs');

const SCOPED_WIDTH_BUCKETS: readonly ScopedWidthBucket[] = [
  'partner',
  'group',
];

const MIN_PREFERRED_WIDTH_PX = 120;
const MAX_PREFERRED_WIDTH_PX = 16000;

const listeners = new Set<() => void>();
const readFailedScopes = new Set<ScopedWidthBucket>();
const inMemoryOverrides = new Map<ScopedWidthBucket, number>();

function notifyListeners(): void {
  listeners.forEach((listener) => listener());
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key === null) {
    inMemoryOverrides.clear();
    notifyListeners();
    return;
  }
  if (event.key.startsWith(RSB_PREFERRED_WIDTH_KEY_PREFIX)) {
    const scope = event.key.slice(RSB_PREFERRED_WIDTH_KEY_PREFIX.length);
    if (scope === 'partner' || scope === 'group') {
      inMemoryOverrides.delete(scope);
    }
    notifyListeners();
  }
}

function storageKeyFor(scope: ScopedWidthBucket): string {
  return `${RSB_PREFERRED_WIDTH_KEY_PREFIX}${scope}`;
}

export function resolveRightTabsWidthScope(ctx: {
  isGroupSession?: boolean;
  isPartnerSession?: boolean;
}): RightTabsWidthScope {
  if (ctx.isGroupSession) return 'group';
  if (ctx.isPartnerSession) return 'partner';
  return 'default';
}

export function readRightTabsPreferredWidth(scope: RightTabsWidthScope): number | undefined {
  if (scope === 'default') return undefined;
  const fallback = inMemoryOverrides.get(scope);
  if (fallback !== undefined) return fallback;
  try {
    const raw = localStorage.getItem(storageKeyFor(scope));
    readFailedScopes.delete(scope);
    if (raw === null) return undefined;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return undefined;
    const rounded = Math.round(parsed);
    if (rounded < MIN_PREFERRED_WIDTH_PX || rounded > MAX_PREFERRED_WIDTH_PX) return undefined;
    return rounded;
  } catch (err) {
    if (!readFailedScopes.has(scope)) {
      readFailedScopes.add(scope);
      log.warn('read right-tabs preferred width failed', { scope, err });
    }
    return undefined;
  }
}

export function writeRightTabsPreferredWidth(
  scope: RightTabsWidthScope,
  width: number,
): boolean {
  if (scope === 'default' || !Number.isFinite(width)) return false;
  const rounded = Math.round(width);
  if (rounded < MIN_PREFERRED_WIDTH_PX || rounded > MAX_PREFERRED_WIDTH_PX) return false;
  const previous = readRightTabsPreferredWidth(scope);
  let persisted = false;
  try {
    const key = storageKeyFor(scope);
    const next = String(rounded);
    if (localStorage.getItem(key) === next && !inMemoryOverrides.has(scope)) return false;
    localStorage.setItem(key, next);
    inMemoryOverrides.delete(scope);
    persisted = true;
  } catch (err) {
    log.warn('write right-tabs preferred width failed', { scope, width: rounded, err });
    inMemoryOverrides.set(scope, rounded);
  }
  if (persisted || previous !== rounded) {
    notifyListeners();
  }
  return persisted;
}

export function clearAllRightTabsPreferredWidths(): void {
  let changed = false;
  for (const scope of SCOPED_WIDTH_BUCKETS) {
    if (inMemoryOverrides.delete(scope)) {
      changed = true;
    }
    try {
      const key = storageKeyFor(scope);
      if (localStorage.getItem(key) !== null) {
        localStorage.removeItem(key);
        changed = true;
      }
    } catch (err) {
      log.warn('clear right-tabs preferred width failed', { scope, err });
    }
  }
  if (changed) notifyListeners();
}

export function subscribeRightTabsPreferredWidths(listener: () => void): () => void {
  const wasEmpty = listeners.size === 0;
  listeners.add(listener);
  if (wasEmpty && typeof window !== 'undefined') {
    window.addEventListener('storage', handleStorageEvent);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== 'undefined') {
      window.removeEventListener('storage', handleStorageEvent);
    }
  };
}
