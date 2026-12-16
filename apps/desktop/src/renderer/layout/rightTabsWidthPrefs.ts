import { createLogger } from '@/lib/logger';
import { RSB_PREFERRED_WIDTH_KEY_PREFIX } from '@/lib/sessionLayoutPrefs';

export type RightTabsWidthScope = 'default' | 'partner' | 'group';

const log = createLogger('layout.rightTabsWidthPrefs');

const SCOPED_WIDTH_BUCKETS: readonly Exclude<RightTabsWidthScope, 'default'>[] = [
  'partner',
  'group',
];

const MIN_PREFERRED_WIDTH_PX = 120;
const MAX_PREFERRED_WIDTH_PX = 16000;

const listeners = new Set<() => void>();
const readFailedScopes = new Set<Exclude<RightTabsWidthScope, 'default'>>();

function notifyListeners(): void {
  listeners.forEach((listener) => listener());
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key === null || event.key.startsWith(RSB_PREFERRED_WIDTH_KEY_PREFIX)) {
    notifyListeners();
  }
}

function storageKeyFor(scope: Exclude<RightTabsWidthScope, 'default'>): string {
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
  try {
    const key = storageKeyFor(scope);
    const next = String(rounded);
    if (localStorage.getItem(key) === next) return false;
    localStorage.setItem(key, next);
  } catch (err) {
    log.warn('write right-tabs preferred width failed', { scope, width: rounded, err });
    return false;
  }
  notifyListeners();
  return true;
}

export function clearAllRightTabsPreferredWidths(): void {
  let changed = false;
  for (const scope of SCOPED_WIDTH_BUCKETS) {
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
