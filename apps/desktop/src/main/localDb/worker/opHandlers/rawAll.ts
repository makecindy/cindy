import type Database from 'better-sqlite3';

import { prepareCachedRawStatement } from '../statementCache.js';
import { normalizeSqlArgs } from './query.js';

export function rawAll(db: Database.Database, args: unknown): unknown[][] {
  const { sql, params } = normalizeSqlArgs(args);
  return prepareCachedRawStatement(db, sql).all(...params) as unknown[][];
}
