import { getHeapStatistics, getHeapSpaceStatistics } from 'node:v8';
import { env as runtimeEnvironment } from 'node:process';
import type Database from 'better-sqlite3';
import { sqliteMemoryArtifact } from '../client/sqliteMemoryArtifact.js';

export interface PrivateWorkerMemoryOptions { enabled: boolean; extensionDirectory?: string }
const STATEMENT = `SELECT
 cindy_private_memory_status(1) AS cacheUsedBytes,
 cindy_private_memory_status(2) AS schemaUsedBytes,
 cindy_private_memory_status(3) AS statementUsedBytes,
 cindy_private_memory_status(0) AS lookasideUsedSlots,
 cindy_private_memory_status(100) AS libraryMemoryUsedBytes,
 cindy_private_memory_status(109) AS libraryMallocCount`;

/** Invoked only through Main's owned worker channel, never a new renderer IPC.
 * lib totals include all handles sharing this SQLite library; db totals belong
 * to this connection. Neither database file size nor configured cache is usage.
 */
export function createPrivateWorkerMemoryReader(options: PrivateWorkerMemoryOptions | undefined) {
  // Vite's worker production build replaces the global process.env with {}.
  // A Node builtin import keeps this gate tied to the actual launch environment.
  const enabled = options?.enabled === true && runtimeEnvironment.CINDY_PERFORMANCE_PRIVATE_MEMORY === '1';
  let loaded: Database.Database | undefined;
  let extensionSha256: string | undefined;
  return (db: Database.Database, release = false) => {
    if (!enabled) return { status: 'disabled' as const };
    const heap = getHeapStatistics();
    const mem = process.memoryUsage();
    const isolate = { usedBytes:heap.used_heap_size, totalBytes:heap.total_heap_size, externalBytes:mem.external,
      arrayBufferBytes:mem.arrayBuffers, spaces:getHeapSpaceStatistics().map(s=>({name:s.space_name,usedBytes:s.space_used_size,sizeBytes:s.space_size})),
      scope:'worker-v8-isolate; RSS deliberately omitted because shared with Main' };
    try {
      if (loaded !== db) {
        if (!options?.extensionDirectory) return { status:'extension-unavailable' as const, isolate };
        const artifact = sqliteMemoryArtifact(options.extensionDirectory);
        db.loadExtension(artifact.file); extensionSha256=artifact.sha256; loaded=db;
      }
      const sample = () => {
        const values = db.prepare(STATEMENT).get() as Record<string, unknown>;
        if (!values || Object.values(values).some(v => typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0))
          throw Error('sqlite-memory-stat-unavailable');
        // SQLite may be built with SQLITE_DEFAULT_MEMSTATUS=0. In that mode
        // library-wide counters report zero despite live connection caches.
        // Preserve that capability ambiguity instead of reporting zero usage.
        return { ...values,
          libraryMemoryUsedBytes: values.libraryMemoryUsedBytes===0 ? null : values.libraryMemoryUsedBytes,
          libraryMallocCount: values.libraryMallocCount===0 ? null : values.libraryMallocCount,
          libraryStatus: values.libraryMemoryUsedBytes===0 ? 'zero-ambiguous-memstatus-may-be-disabled' : 'collected',
        } as Record<string, number|string|null>;
      };
      const before=sample();
      let after: Record<string, number|string|null> | null = null, releaseResult: number | null = null;
      if (release) {
        releaseResult=(db.prepare('SELECT cindy_private_release_memory() AS result').get() as {result:number}).result;
        after=sample();
      }
      return { status:'collected' as const, isolate, sqlite:{before,after,releaseRequested:release,releaseResult,extensionSha256,
        connectionScope:'cacheUsedBytes/schemaUsedBytes/statementUsedBytes/lookasideUsedSlots: current DB connection',
        libraryScope:'libraryMemoryUsedBytes/libraryMallocCount: same SQLite library across connections, not exclusive Worker',
        releaseScope:'sqlite3_db_release_memory releases unused connection caches; no schema or persistent rows changed'} };
    } catch { return { status:'sqlite-diagnostic-failed' as const, isolate }; }
  };
}
