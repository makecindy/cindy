import type Database from 'better-sqlite3';

import {
  clearStatementCache,
  getCachedStatementIfPresent,
  isSchemaChangingSql,
  prepareCachedStatement,
} from '../statementCache.js';
import { normalizeSqlArgs } from './query.js';

export interface RunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export function exec(db: Database.Database, args: unknown): RunResult {
  const { sql, params } = normalizeSqlArgs(args);
  const cached = getCachedStatementIfPresent(db, sql);
  if (cached !== undefined) {
    const info = cached.run(...params);
    return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
  }
  if (isSchemaChangingSql(sql)) {
    try {
      const info = db.prepare(sql).run(...params);
      return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
    } finally {
      clearStatementCache(db);
    }
  }
  const info = prepareCachedStatement(db, sql).run(...params);
  return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
}
