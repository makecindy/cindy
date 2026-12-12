import { createLogger } from '@/lib/logger';

import type { ConversationSearchSortBy } from '../../../../shared/conversationSearch';

const log = createLogger('ConversationSearchPrefs');

export const SEARCH_SORT_BY_KEY = 'cc-agent.search.sortBy';

export const DEFAULT_SEARCH_SORT_BY: ConversationSearchSortBy = 'relevance';

const SORT_BY_VALUES: ReadonlySet<string> = new Set<ConversationSearchSortBy>([
  'relevance',
  'activityDesc',
  'activityAsc',
]);

function safeStorage(): Storage | null {
  try {
    if (typeof globalThis !== 'undefined' && typeof globalThis.localStorage !== 'undefined') {
      return globalThis.localStorage;
    }
  } catch {
  }
  return null;
}

export function loadSearchSortBy(): ConversationSearchSortBy {
  const storage = safeStorage();
  if (!storage) return DEFAULT_SEARCH_SORT_BY;
  let raw: string | null = null;
  try {
    raw = storage.getItem(SEARCH_SORT_BY_KEY);
  } catch (err) {
    log.warn('failed to read sortBy:', err);
    return DEFAULT_SEARCH_SORT_BY;
  }
  if (raw && SORT_BY_VALUES.has(raw)) return raw as ConversationSearchSortBy;
  return DEFAULT_SEARCH_SORT_BY;
}

export function persistSearchSortBy(sortBy: ConversationSearchSortBy): void {
  const storage = safeStorage();
  if (!storage) return;
  try {
    storage.setItem(SEARCH_SORT_BY_KEY, sortBy);
  } catch (err) {
    log.warn('failed to persist sortBy:', err);
  }
}

let cached: ConversationSearchSortBy | null = null;
const listeners = new Set<() => void>();
let storageHandler: ((event: StorageEvent) => void) | null = null;

function emit(): void {
  for (const listener of [...listeners]) listener();
}

function normalize(raw: string | null | undefined): ConversationSearchSortBy {
  return raw && SORT_BY_VALUES.has(raw)
    ? (raw as ConversationSearchSortBy)
    : DEFAULT_SEARCH_SORT_BY;
}

function attachStorageListener(): void {
  if (storageHandler || typeof window === 'undefined') return;
  storageHandler = (event: StorageEvent) => {
    if (event.key !== SEARCH_SORT_BY_KEY) return;
    const next = normalize(event.newValue);
    if (next === cached) return;
    cached = next;
    emit();
  };
  window.addEventListener('storage', storageHandler);
}

export function getSearchSortBy(): ConversationSearchSortBy {
  if (cached === null) cached = loadSearchSortBy();
  return cached;
}

export function setSearchSortBy(next: ConversationSearchSortBy): void {
  if (getSearchSortBy() === next) return;
  cached = next;
  persistSearchSortBy(next);
  emit();
}

export function subscribeSearchSortBy(onStoreChange: () => void): () => void {
  attachStorageListener();
  listeners.add(onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
  };
}

export function __resetSearchSortByStoreForTests(): void {
  cached = null;
  listeners.clear();
  if (storageHandler && typeof window !== 'undefined') {
    window.removeEventListener('storage', storageHandler);
  }
  storageHandler = null;
}
