import type Database from 'better-sqlite3';

import { prepareCachedRawStatement } from '../statementCache.js';
import { normalizeSqlArgs } from './query.js';

export function rawGet(db: Database.Database, args: unknown): unknown[] | undefined {
  const { sql, params } = normalizeSqlArgs(args);
  return prepareCachedRawStatement(db, sql).get(...params) as unknown[] | undefined;
}
