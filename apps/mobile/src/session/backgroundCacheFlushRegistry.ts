type CacheFlusher = () => Promise<unknown> | void;

const cacheFlushers = new Map<string, CacheFlusher>();

export function registerBackgroundCacheFlusher(id: string, flush: CacheFlusher): () => void {
  cacheFlushers.set(id, flush);
  return () => {
    if (cacheFlushers.get(id) === flush) cacheFlushers.delete(id);
  };
}

export function listBackgroundCacheFlushers(): CacheFlusher[] {
  return [...cacheFlushers.values()];
}
