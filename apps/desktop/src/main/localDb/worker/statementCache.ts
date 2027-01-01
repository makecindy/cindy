import type Database from 'better-sqlite3';

export const DEFAULT_STATEMENT_CACHE_CAPACITY = 256;
export const MAX_CACHEABLE_SQL_LENGTH = 16_384;

const SCHEMA_CHANGING_KEYWORDS = new Set([
  'CREATE',
  'DROP',
  'ALTER',
  'ATTACH',
  'DETACH',
  'VACUUM',
  'REINDEX',
  'ANALYZE',
]);

const UNCACHEABLE_ONLY_KEYWORDS = new Set([
  'PRAGMA',
  'BEGIN',
  'COMMIT',
  'END',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'EXPLAIN',
]);

interface StatementBucket {
  map: Map<string, Database.Statement>;
  lastSql: string | undefined;
  lastStmt: Database.Statement | undefined;
}

interface DualStatementCache {
  stmt: StatementBucket;
  rawStmt: StatementBucket;
  capacity: number;
}

const cachesByDb = new WeakMap<Database.Database, DualStatementCache>();

function createBucket(): StatementBucket {
  return {
    map: new Map(),
    lastSql: undefined,
    lastStmt: undefined,
  };
}

function getOrCreateCache(db: Database.Database): DualStatementCache {
  let cache = cachesByDb.get(db);
  if (!cache) {
    cache = {
      stmt: createBucket(),
      rawStmt: createBucket(),
      capacity: DEFAULT_STATEMENT_CACHE_CAPACITY,
    };
    cachesByDb.set(db, cache);
  }
  return cache;
}

function lookupBucket(bucket: StatementBucket, sql: string): Database.Statement | undefined {
  if (bucket.lastSql === sql) {
    return bucket.lastStmt;
  }
  const existing = bucket.map.get(sql);
  if (existing === undefined) {
    return undefined;
  }
  bucket.map.delete(sql);
  bucket.map.set(sql, existing);
  bucket.lastSql = sql;
  bucket.lastStmt = existing;
  return existing;
}

function storeBucket(
  bucket: StatementBucket,
  sql: string,
  stmt: Database.Statement,
  capacity: number,
): void {
  if (capacity <= 0) return;
  if (bucket.map.size >= capacity) {
    const oldestKey = bucket.map.keys().next().value;
    if (oldestKey !== undefined) {
      bucket.map.delete(oldestKey);
      if (bucket.lastSql === oldestKey) {
        bucket.lastSql = undefined;
        bucket.lastStmt = undefined;
      }
    }
  }
  bucket.map.set(sql, stmt);
  bucket.lastSql = sql;
  bucket.lastStmt = stmt;
}

function skipLeadingWhitespaceAndComments(sql: string): number {
  let i = 0;
  const len = sql.length;
  while (i < len) {
    const ch = sql.charCodeAt(i);
    if (ch <= 32) {
      i += 1;
      continue;
    }
    if (ch === 45 && i + 1 < len && sql.charCodeAt(i + 1) === 45) {
      const nl = sql.indexOf('\n', i + 2);
      if (nl === -1) return len;
      i = nl + 1;
      continue;
    }
    if (ch === 47 && i + 1 < len && sql.charCodeAt(i + 1) === 42) {
      const close = sql.indexOf('*/', i + 2);
      if (close === -1) return len;
      i = close + 2;
      continue;
    }
    break;
  }
  return i;
}

function extractLeadingKeyword(sql: string): string {
  const start = skipLeadingWhitespaceAndComments(sql);
  let end = start;
  while (end < sql.length) {
    const ch = sql.charCodeAt(end);
    const isAlpha = (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
    if (!isAlpha) break;
    end += 1;
  }
  return sql.slice(start, end).toUpperCase();
}

export function isSchemaChangingSql(sql: string): boolean {
  const keyword = extractLeadingKeyword(sql);
  return SCHEMA_CHANGING_KEYWORDS.has(keyword) || keyword === 'PRAGMA';
}

export function isUncacheableSql(sql: string): boolean {
  if (sql.length > MAX_CACHEABLE_SQL_LENGTH) return true;
  const keyword = extractLeadingKeyword(sql);
  return SCHEMA_CHANGING_KEYWORDS.has(keyword) || UNCACHEABLE_ONLY_KEYWORDS.has(keyword);
}

export function getCachedStatementIfPresent(
  db: Database.Database,
  sql: string,
): Database.Statement | undefined {
  const cache = cachesByDb.get(db);
  if (!cache) return undefined;
  return lookupBucket(cache.stmt, sql);
}

export function prepareCachedStatement(
  db: Database.Database,
  sql: string,
): Database.Statement {
  const cache = getOrCreateCache(db);
  const hit = lookupBucket(cache.stmt, sql);
  if (hit !== undefined) return hit;

  const stmt = db.prepare(sql);
  if (!isUncacheableSql(sql)) {
    storeBucket(cache.stmt, sql, stmt, cache.capacity);
  }
  return stmt;
}

export function prepareCachedRawStatement(
  db: Database.Database,
  sql: string,
): Database.Statement {
  const cache = getOrCreateCache(db);
  const hit = lookupBucket(cache.rawStmt, sql);
  if (hit !== undefined) return hit;

  const stmt = db.prepare(sql).raw(true);
  if (!isUncacheableSql(sql)) {
    storeBucket(cache.rawStmt, sql, stmt, cache.capacity);
  }
  return stmt;
}

export function clearStatementCache(db: Database.Database): void {
  const cache = cachesByDb.get(db);
  if (!cache) return;
  cache.stmt.map.clear();
  cache.stmt.lastSql = undefined;
  cache.stmt.lastStmt = undefined;
  cache.rawStmt.map.clear();
  cache.rawStmt.lastSql = undefined;
  cache.rawStmt.lastStmt = undefined;
}

export function setStatementCacheCapacity(db: Database.Database, capacity: number): void {
  const cache = getOrCreateCache(db);
  cache.capacity = Math.max(0, Math.floor(capacity));
  while (cache.stmt.map.size > cache.capacity) {
    const oldestKey = cache.stmt.map.keys().next().value;
    if (oldestKey === undefined) break;
    cache.stmt.map.delete(oldestKey);
    if (cache.stmt.lastSql === oldestKey) {
      cache.stmt.lastSql = undefined;
      cache.stmt.lastStmt = undefined;
    }
  }
  while (cache.rawStmt.map.size > cache.capacity) {
    const oldestKey = cache.rawStmt.map.keys().next().value;
    if (oldestKey === undefined) break;
    cache.rawStmt.map.delete(oldestKey);
    if (cache.rawStmt.lastSql === oldestKey) {
      cache.rawStmt.lastSql = undefined;
      cache.rawStmt.lastStmt = undefined;
    }
  }
}

export function getStatementCacheStats(db: Database.Database): {
  stmtCount: number;
  rawStmtCount: number;
} {
  const cache = cachesByDb.get(db);
  if (!cache) return { stmtCount: 0, rawStmtCount: 0 };
  return {
    stmtCount: cache.stmt.map.size,
    rawStmtCount: cache.rawStmt.map.size,
  };
}
