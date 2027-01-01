import type Database from 'better-sqlite3';

export function readSqliteMemoryLimits(db: Database.Database) {
  try {
    const cacheKiB = db.pragma('cache_size', { simple: true });
    const mmap = db.pragma('mmap_size', { simple: true });
    return {
      ...(typeof cacheKiB === 'number' && cacheKiB < 0 ? { sqliteCacheTargetKiB: -cacheKiB } : {}),
      ...(typeof mmap === 'number' && mmap >= 0 ? { sqliteMmapLimitBytes: mmap } : {}),
    };
  } catch {
    return {};
  }
}
