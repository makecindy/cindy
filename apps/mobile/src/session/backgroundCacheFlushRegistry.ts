type CacheFlusher = () => Promise<unknown> | void;

const cacheFlushers = new Map<string, CacheFlusher>();

/**
 * Pure-JS registry for disk-cache flushers invoked when the app leaves `active`.
 * Kept separate from `react-native` so pure Node unit tests can import store/cache
 * modules without mocking React Native.
 */
export function registerBackgroundCacheFlusher(id: string, flush: CacheFlusher): () => void {
  cacheFlushers.set(id, flush);
  return () => {
    if (cacheFlushers.get(id) === flush) cacheFlushers.delete(id);
  };
}

export function listBackgroundCacheFlushers(): CacheFlusher[] {
  return [...cacheFlushers.values()];
}
