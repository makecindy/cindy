import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

import { resolveBetterSqliteNativeBinding } from './betterSqliteFactory';

export const TRACKED_DBSTAT_TABLES = [
  'messages',
  'messages_fts',
  'chat_cache_messages',
  'subagent_transcript_entries',
  'chat_messages_vec_v1',
] as const;

export type TrackedDbstatTableName = (typeof TRACKED_DBSTAT_TABLES)[number];

export interface DbstatObjectBreakdown {
  name: string;
  pages: number;
  totalBytes: number;
  unusedBytes: number;
}

export interface DatabaseFragmentationReport {
  dbFilePath: string;
  mainBytes: number;
  walBytes: number;
  totalBytes: number;
  pageSize: number;
  pageCount: number;
  freelistCount: number;
  freelistBytes: number;
  autoVacuum: number;
  dbstatUnusedBytes: number | null;
  topObjects: DbstatObjectBreakdown[];
  trackedTables: DbstatObjectBreakdown[];
}

export interface DbstatDiagnosticSummary {
  mainBytes: number;
  walBytes: number;
  totalBytes: number;
  freelistBytes: number;
  dbstatUnusedBytes: number | null;
  trackedTables: DbstatObjectBreakdown[];
  topObjects: DbstatObjectBreakdown[];
}

export interface InspectDatabaseFragmentationOptions {
  topLimit?: number;
}

const TRACKED_DBSTAT_SQL = `
  SELECT family AS name,
         COUNT(*) AS pages,
         COALESCE(SUM(pgsize), 0) AS totalBytes,
         COALESCE(SUM(unused), 0) AS unusedBytes
    FROM (
      SELECT CASE
               WHEN name = 'messages' THEN 'messages'
               WHEN name = 'messages_fts' OR name LIKE 'messages_fts_%' THEN 'messages_fts'
               WHEN name = 'chat_cache_messages' THEN 'chat_cache_messages'
               WHEN name = 'subagent_transcript_entries' THEN 'subagent_transcript_entries'
               WHEN name = 'chat_messages_vec_v1' OR name LIKE 'chat_messages_vec_v1_%' THEN 'chat_messages_vec_v1'
               ELSE NULL
             END AS family,
             pgsize,
             unused
        FROM dbstat
    )
   WHERE family IS NOT NULL
   GROUP BY family
   ORDER BY totalBytes DESC, family ASC
`;

export function formatDbstatDiagnosticSummary(
  report: DatabaseFragmentationReport,
): DbstatDiagnosticSummary {
  return {
    mainBytes: report.mainBytes,
    walBytes: report.walBytes,
    totalBytes: report.totalBytes,
    freelistBytes: report.freelistBytes,
    dbstatUnusedBytes: report.dbstatUnusedBytes,
    trackedTables: report.trackedTables,
    topObjects: report.topObjects,
  };
}

export function inspectDatabaseFragmentation(
  dbFilePath: string,
  options: InspectDatabaseFragmentationOptions = {},
): DatabaseFragmentationReport {
  const resolved = path.resolve(dbFilePath);
  const mainBytes = fs.statSync(resolved).size;
  let walBytes = 0;
  try {
    walBytes = fs.statSync(`${resolved}-wal`).size;
  } catch {
    walBytes = 0;
  }

  const topLimit = Math.max(0, Math.min(50, Math.floor(options.topLimit ?? 10)));
  const nativeBinding = resolveBetterSqliteNativeBinding();
  const db = new Database(resolved, {
    readonly: true,
    fileMustExist: true,
    ...(nativeBinding ? { nativeBinding } : {}),
  });

  try {
    const pageSize = Number(db.pragma('page_size', { simple: true }) ?? 4096);
    const pageCount = Number(db.pragma('page_count', { simple: true }) ?? 0);
    const freelistCount = Number(db.pragma('freelist_count', { simple: true }) ?? 0);
    const autoVacuum = Number(db.pragma('auto_vacuum', { simple: true }) ?? 0);
    const freelistBytes = freelistCount * pageSize;

    let dbstatUnusedBytes: number | null = null;
    let topObjects: DbstatObjectBreakdown[] = [];
    let trackedTables: DbstatObjectBreakdown[] = [];
    try {
      const totalRow = db
        .prepare('SELECT COALESCE(SUM(unused), 0) AS unusedBytes FROM dbstat')
        .get() as { unusedBytes?: number } | undefined;
      if (
        totalRow &&
        typeof totalRow.unusedBytes === 'number' &&
        Number.isFinite(totalRow.unusedBytes)
      ) {
        dbstatUnusedBytes = totalRow.unusedBytes;
      }
      if (topLimit > 0) {
        const rows = db
          .prepare(
            `SELECT name,
                    COUNT(*) AS pages,
                    COALESCE(SUM(pgsize), 0) AS totalBytes,
                    COALESCE(SUM(unused), 0) AS unusedBytes
               FROM dbstat
              GROUP BY name
              ORDER BY totalBytes DESC, name ASC
              LIMIT ?`,
          )
          .all(topLimit) as Array<{
          name: string;
          pages: number;
          totalBytes: number;
          unusedBytes: number;
        }>;
        topObjects = rows.map((row) => ({
          name: row.name,
          pages: Number(row.pages),
          totalBytes: Number(row.totalBytes),
          unusedBytes: Number(row.unusedBytes),
        }));
      }
      const trackedRows = db.prepare(TRACKED_DBSTAT_SQL).all() as Array<{
        name: string;
        pages: number;
        totalBytes: number;
        unusedBytes: number;
      }>;
      trackedTables = trackedRows.map((row) => ({
        name: row.name,
        pages: Number(row.pages),
        totalBytes: Number(row.totalBytes),
        unusedBytes: Number(row.unusedBytes),
      }));
    } catch {
      dbstatUnusedBytes = null;
      topObjects = [];
      trackedTables = [];
    }

    return {
      dbFilePath: resolved,
      mainBytes,
      walBytes,
      totalBytes: mainBytes + walBytes,
      pageSize,
      pageCount,
      freelistCount,
      freelistBytes,
      autoVacuum,
      dbstatUnusedBytes,
      topObjects,
      trackedTables,
    };
  } finally {
    db.close();
  }
}
