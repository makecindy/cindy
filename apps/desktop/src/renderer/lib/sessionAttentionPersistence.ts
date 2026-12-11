const STORAGE_PREFIX = 'cindy.sessionAttentionDone.v1:';
export const SESSION_ATTENTION_DONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_ATTENTION_DONE_MAX_ENTRIES = 500;

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function ownerPrefix(ownerId: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(ownerId)}:`;
}

function removeQuietly(store: Storage, key: string): void {
  try {
    store.removeItem(key);
  } catch {
  }
}

export function updatePersistedSessionAttentionDone(
  ownerId: string,
  changes: ReadonlyMap<string, boolean>,
  now = Date.now(),
): void {
  const store = storage();
  if (!store || changes.size === 0) return;
  const prefix = ownerPrefix(ownerId);
  for (const [sessionId, done] of changes) {
    if (!sessionId) continue;
    const key = `${prefix}${encodeURIComponent(sessionId)}`;
    try {
      if (!done) store.removeItem(key);
      else if (store.getItem(key) === null) store.setItem(key, String(now));
    } catch {
    }
  }
}

export function readPersistedSessionAttentionDone(ownerId: string, now = Date.now()): string[] {
  const store = storage();
  if (!store) return [];
  const prefix = ownerPrefix(ownerId);
  const entries: Array<{ key: string; sessionId: string; markedAt: number }> = [];
  const stale: string[] = [];
  try {
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (!key?.startsWith(prefix)) continue;
      let sessionId = '';
      try {
        sessionId = decodeURIComponent(key.slice(prefix.length));
      } catch {
        sessionId = '';
      }
      const markedAt = Number(store.getItem(key));
      if (!sessionId || !Number.isFinite(markedAt) || now - markedAt > SESSION_ATTENTION_DONE_TTL_MS) {
        stale.push(key);
      } else {
        entries.push({ key, sessionId, markedAt });
      }
    }
  } catch {
    return [];
  }
  entries.sort((left, right) => right.markedAt - left.markedAt);
  for (const entry of entries.slice(SESSION_ATTENTION_DONE_MAX_ENTRIES)) stale.push(entry.key);
  for (const key of stale) removeQuietly(store, key);
  return entries.slice(0, SESSION_ATTENTION_DONE_MAX_ENTRIES).map((entry) => entry.sessionId);
}
