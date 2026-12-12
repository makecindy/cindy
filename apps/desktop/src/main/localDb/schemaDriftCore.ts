import path from 'node:path';
import type Database from 'better-sqlite3';

import {
  getReusableMigrationDirectorySnapshot,
  hashMigrationFile,
  MIGRATION_SQL_FILE_RE,
  type MigrationDirectorySnapshot,
} from './migrationRunner.js';

export interface DriftEntry {
  seq: number;
  fileName: string;
  recordedHash: string;
  currentHash: string | null;
  kind: 'drifted' | 'missing';
}

export type DriftStatus = 'clean' | 'drifted' | 'unknown';

export interface DriftReport {
  status: DriftStatus;
  entries: DriftEntry[];
}

export type SchemaDriftWarning =
  | { kind: 'queryFailed'; error: unknown }
  | { kind: 'hashFailed'; fileName: string; error: unknown };

interface HistoryRow {
  seq: number;
  file_name: string;
  content_hash: string;
}

export function detectSchemaDriftInDir(
  db: Database.Database,
  drizzleDir: string,
  onWarning?: (warning: SchemaDriftWarning) => void,
  precomputedSnapshot?: MigrationDirectorySnapshot,
): DriftReport {
  if (!tableExists(db, 'migration_history')) {
    return { status: 'unknown', entries: [] };
  }

  let rows: HistoryRow[];
  try {
    rows = db
      .prepare(`SELECT seq, file_name, content_hash FROM migration_history`)
      .all() as HistoryRow[];
  } catch (err) {
    onWarning?.({ kind: 'queryFailed', error: err });
    return { status: 'unknown', entries: [] };
  }

  const snapshot = precomputedSnapshot ?? getReusableMigrationDirectorySnapshot(drizzleDir);
  const entries: DriftEntry[] = [];
  let incomplete = false;
  for (const row of rows) {
    if (snapshot) {
      if (Object.prototype.hasOwnProperty.call(snapshot.sqlHashesByFileName, row.file_name)) {
        const currentHash = snapshot.sqlHashesByFileName[row.file_name];
        if (currentHash !== row.content_hash) {
          entries.push({
            seq: row.seq,
            fileName: row.file_name,
            recordedHash: row.content_hash,
            currentHash,
            kind: 'drifted',
          });
        }
        continue;
      }
      if (MIGRATION_SQL_FILE_RE.test(row.file_name)) {
        entries.push({
          seq: row.seq,
          fileName: row.file_name,
          recordedHash: row.content_hash,
          currentHash: null,
          kind: 'missing',
        });
        continue;
      }
    }
    const filePath = path.join(drizzleDir, row.file_name);
    let currentHash: string;
    try {
      currentHash = hashMigrationFile(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        entries.push({
          seq: row.seq,
          fileName: row.file_name,
          recordedHash: row.content_hash,
          currentHash: null,
          kind: 'missing',
        });
        continue;
      }
      onWarning?.({ kind: 'hashFailed', fileName: row.file_name, error: err });
      incomplete = true;
      continue;
    }
    if (currentHash !== row.content_hash) {
      entries.push({
        seq: row.seq,
        fileName: row.file_name,
        recordedHash: row.content_hash,
        currentHash,
        kind: 'drifted',
      });
    }
  }

  return {
    status: entries.length > 0 ? 'drifted' : incomplete ? 'unknown' : 'clean',
    entries,
  };
}

function tableExists(db: Database.Database, name: string): boolean {
  return !!db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`)
    .get(name);
}
