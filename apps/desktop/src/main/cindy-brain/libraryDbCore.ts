export interface SqlitePreparedStatement {
  readonly reader: boolean;
  readonly readonly?: boolean;
  run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  iterate(...params: unknown[]): Iterable<unknown>;
}
export interface SqliteDatabase {
  prepare(sql: string): SqlitePreparedStatement;
  pragma(source: string): unknown;
  exec(sql: string): void;
  close(): void;
  backup(destination: string): Promise<void>;
  transaction<T>(fn: () => T): () => T;
}
export type SqliteDatabaseConstructor = new (path: string, options?: { readonly?: boolean; nativeBinding?: string }) => SqliteDatabase;

const ALLOWED_FIRST_WORDS = new Set([
  'SELECT', 'WITH', 'INSERT', 'REPLACE', 'UPDATE', 'DELETE',
  'CREATE', 'DROP', 'ALTER', 'REINDEX', 'ANALYZE',
]);

export const LIBRARY_DB_MAX_ROWS = 2000;
export const LIBRARY_DB_MAX_RESULT_BYTES = 16 * 1024 * 1024;

export function gateSqlStatement(sql: unknown): { ok: true } | { ok: false; reason: string } {
  if (typeof sql !== 'string' || sql.trim().length === 0) {
    return { ok: false, reason: 'sql 必须是非空字符串' };
  }
  const s = sql;
  let i = 0;
  for (;;) {
    while (i < s.length && /\s/.test(s[i])) i += 1;
    if (s.startsWith('--', i)) {
      while (i < s.length && s[i] !== '\n') i += 1;
      continue;
    }
    if (s.startsWith('/*', i)) {
      const end = s.indexOf('*/', i + 2);
      if (end === -1) return { ok: false, reason: '未闭合的块注释' };
      i = end + 2;
      continue;
    }
    break;
  }
  const word = /^[A-Za-z_]+/.exec(s.slice(i))?.[0]?.toUpperCase();
  if (!word) return { ok: false, reason: '无法识别语句首词' };
  if (!ALLOWED_FIRST_WORDS.has(word)) {
    return {
      ok: false,
      reason: `不允许的语句类型:${word}(仅 DML/DDL 白名单;ATTACH/PRAGMA/VACUUM/事务语句一律拒绝)`,
    };
  }
  return { ok: true };
}

function validateParams(params: unknown): { ok: true; args: unknown[] | [Record<string, unknown>] } | { ok: false; reason: string } {
  if (params === undefined || params === null) return { ok: true, args: [] };
  if (Array.isArray(params)) {
    for (const v of params) {
      if (!isBindable(v)) return { ok: false, reason: `参数类型不可绑定:${typeof v}` };
    }
    return { ok: true, args: params };
  }
  if (typeof params === 'object') {
    for (const [k, v] of Object.entries(params as Record<string, unknown>)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
        return { ok: false, reason: `命名参数键非法:${k}(SQL 里写 :id,参数键写 id)` };
      }
      if (!isBindable(v)) return { ok: false, reason: `参数类型不可绑定:${typeof v}` };
    }
    return { ok: true, args: [params] };
  }
  return { ok: false, reason: 'params 只接受数组或命名参数对象' };
}

function isBindable(v: unknown): boolean {
  return (
    v === null ||
    typeof v === 'number' ||
    typeof v === 'bigint' ||
    typeof v === 'string' ||
    v instanceof Uint8Array
  );
}

interface OpenDatabases {
  [dbPath: string]: SqliteDatabase;
}

export type LibraryDbFailureCode =
  | 'DB_STATEMENT_REJECTED'
  | 'DB_PARAMS_INVALID'
  | 'DB_ROW_LIMIT'
  | 'DB_NOT_OPEN'
  | 'DB_ERROR'
  | 'DB_MIGRATION_CONFLICT'
  | 'DB_WRITE_BLOCKED';

function isReadonlyStatement(stmt: SqlitePreparedStatement): boolean {
  return stmt.readonly === true && stmt.reader === true;
}

export type LibraryDbResult<T> = { ok: true } & T | { ok: false; code: LibraryDbFailureCode; message: string };

export function createLibraryDbCore(opts: {
  DatabaseCtor: SqliteDatabaseConstructor;
  nativeBinding?: string;
  onLog?: (msg: string, meta?: Record<string, unknown>) => void;
}) {
  const open: OpenDatabases = {};
  const unfinished = new Set<SqliteDatabase>();

  function requireOpen(dbPath: string): SqliteDatabase | null {
    return open[dbPath] ?? null;
  }

  async function openDatabase(dbPath: string): Promise<LibraryDbResult<{ opened: true }>> {
    if (open[dbPath]) return { ok: true, opened: true };
    const db = new opts.DatabaseCtor(dbPath, opts.nativeBinding ? { nativeBinding: opts.nativeBinding } : undefined);
    unfinished.add(db);
    try {
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = NORMAL');
      db.pragma('foreign_keys = ON');
      db.pragma('busy_timeout = 5000');
      db.pragma('temp_store = MEMORY');
      db.pragma('cache_size = -16384');
      db.pragma('mmap_size = 0');
    } catch (error) {
      try { db.close(); }
      catch (closeError) { throw new AggregateError([error,closeError],'Library database initialization and close failed'); }
      unfinished.delete(db);
      throw error;
    }
    unfinished.delete(db);
    open[dbPath] = db;
    return { ok: true, opened: true };
  }

  function closeDatabase(dbPath: string): boolean {
    const db = open[dbPath];
    if (!db) return false;
    delete open[dbPath];
    try {
      db.close();
    } catch {
      unfinished.add(db);
    }
    return true;
  }

  function closeAll(): void {
    for (const p of Object.keys(open)) closeDatabase(p);
    for (const db of unfinished) {
      try { db.close(); unfinished.delete(db); } catch {}
    }
  }

  function execStatement(
    dbPath: string,
    sql: string,
    params: unknown,
    options?: { readonlyOnly?: boolean },
  ): LibraryDbResult<{
    rows?: unknown[];
    changes?: number;
    lastInsertRowid?: string | number;
  }> {
    const readonlyOnly = options?.readonlyOnly === true;
    const gate = gateSqlStatement(sql);
    if (!gate.ok) {
      return readonlyOnly
        ? { ok: false, code: 'DB_WRITE_BLOCKED', message: gate.reason }
        : { ok: false, code: 'DB_STATEMENT_REJECTED', message: gate.reason };
    }
    const p = validateParams(params);
    if (!readonlyOnly && !p.ok) return { ok: false, code: 'DB_PARAMS_INVALID', message: p.reason };
    const db = requireOpen(dbPath);
    if (!db) {
      return readonlyOnly
        ? { ok: false, code: 'DB_WRITE_BLOCKED', message: '数据库未打开(先 db.open)' }
        : { ok: false, code: 'DB_NOT_OPEN', message: '数据库未打开(先 db.open)' };
    }
    let stmt: SqlitePreparedStatement;
    try {
      stmt = db.prepare(sql);
    } catch (err) {
      return readonlyOnly
        ? { ok: false, code: 'DB_WRITE_BLOCKED', message: err instanceof Error ? err.message : String(err) }
        : { ok: false, code: 'DB_ERROR', message: err instanceof Error ? err.message : String(err) };
    }
    if (readonlyOnly && !isReadonlyStatement(stmt)) {
      return { ok: false, code: 'DB_WRITE_BLOCKED', message: '当前仅允许只读查询' };
    }
    if (!p.ok) return { ok: false, code: 'DB_PARAMS_INVALID', message: p.reason };
    if (stmt.reader) {
      const rows: unknown[] = [];
      let totalBytes = 0;
      try {
        for (const row of stmt.iterate(...(p.args as unknown[]))) {
          if (rows.length >= LIBRARY_DB_MAX_ROWS) {
            return { ok: false, code: 'DB_ROW_LIMIT', message: `结果集超行数上限(${LIBRARY_DB_MAX_ROWS});请加 LIMIT` };
          }
          const rowJson = JSON.stringify(row) ?? '';
          const rowBytes = Buffer.byteLength(rowJson, 'utf8');
          if (rowBytes > LIBRARY_DB_MAX_RESULT_BYTES) {
            return { ok: false, code: 'DB_ROW_LIMIT', message: '单行结果超字节上限;请缩小查询列/分页' };
          }
          totalBytes += rowBytes;
          if (totalBytes > LIBRARY_DB_MAX_RESULT_BYTES) {
            return { ok: false, code: 'DB_ROW_LIMIT', message: '结果集超字节上限;请加 LIMIT 或分页' };
          }
          rows.push(row);
        }
      } catch (err) {
        return { ok: false, code: 'DB_ERROR', message: err instanceof Error ? err.message : String(err) };
      }
      return { ok: true, rows };
    }
    try {
      const out = stmt.run(...(p.args as unknown[]));
      return {
        ok: true,
        changes: out.changes,
        lastInsertRowid: typeof out.lastInsertRowid === 'bigint' ? out.lastInsertRowid.toString() : out.lastInsertRowid,
      };
    } catch (err) {
      return { ok: false, code: 'DB_ERROR', message: err instanceof Error ? err.message : String(err) };
    }
  }

  function batch(dbPath: string, statements: Array<{ sql: string; params?: unknown }>): LibraryDbResult<{ applied: number }> {
    if (!Array.isArray(statements) || statements.length === 0) {
      return { ok: false, code: 'DB_PARAMS_INVALID', message: 'statements 必须是非空数组' };
    }
    if (statements.length > 200) {
      return { ok: false, code: 'DB_PARAMS_INVALID', message: '单批最多 200 条语句' };
    }
    const db = requireOpen(dbPath);
    if (!db) return { ok: false, code: 'DB_NOT_OPEN', message: '数据库未打开(先 db.open)' };
    for (const st of statements) {
      const gate = gateSqlStatement(st.sql);
      if (!gate.ok) return { ok: false, code: 'DB_STATEMENT_REJECTED', message: gate.reason };
      const p = validateParams(st.params);
      if (!p.ok) return { ok: false, code: 'DB_PARAMS_INVALID', message: p.reason };
    }
    let applied = 0;
    try {
      const tx = db.transaction(() => {
        for (const st of statements) {
          const gate = gateSqlStatement(st.sql);
          if (!gate.ok) throw new Error(gate.reason);
          db.prepare(st.sql).run(...(normalizeArgs(st.params) as unknown[]));
          applied += 1;
        }
      });
      tx();
    } catch (err) {
      return { ok: false, code: 'DB_ERROR', message: `批事务已回滚:${err instanceof Error ? err.message : String(err)}` };
    }
    return { ok: true, applied };
  }

  function migrate(
    dbPath: string,
    targetVersion: number,
    steps: Array<{ toVersion: number; sql: string[] }>,
  ): LibraryDbResult<{ fromVersion: number; toVersion: number }> {
    if (!Number.isInteger(targetVersion) || targetVersion < 0) {
      return { ok: false, code: 'DB_PARAMS_INVALID', message: 'targetVersion 必须是非负整数' };
    }
    if (!Array.isArray(steps) || steps.length === 0) {
      return { ok: false, code: 'DB_PARAMS_INVALID', message: 'steps 必须是非空数组' };
    }
    const db = requireOpen(dbPath);
    if (!db) return { ok: false, code: 'DB_NOT_OPEN', message: '数据库未打开(先 db.open)' };
    for (const step of steps) {
      if (!Number.isInteger(step.toVersion) || step.toVersion <= 0 || !Array.isArray(step.sql)) {
        return { ok: false, code: 'DB_PARAMS_INVALID', message: 'step 形态非法(toVersion/sql[])' };
      }
      for (const sql of step.sql) {
        const gate = gateSqlStatement(sql);
        if (!gate.ok) return { ok: false, code: 'DB_STATEMENT_REJECTED', message: gate.reason };
      }
    }
    for (let i = 1; i < steps.length; i += 1) {
      if (steps[i].toVersion !== steps[i - 1].toVersion + 1) {
        return { ok: false, code: 'DB_PARAMS_INVALID', message: 'steps 的 toVersion 必须连续递增' };
      }
    }
    const current = readUserVersion(db);
    if (current > targetVersion) {
      return {
        ok: false,
        code: 'DB_MIGRATION_CONFLICT',
        message: `数据库版本(${current})高于目标(${targetVersion});插件版本过旧`,
      };
    }
    let last = current;
    for (const step of steps) {
      if (step.toVersion <= current) continue;
      if (step.toVersion !== last + 1) {
        return { ok: false, code: 'DB_PARAMS_INVALID', message: `steps 缺少版本 ${last + 1}` };
      }
      try {
        const tx = db.transaction(() => {
          for (const sql of step.sql) {
            db.prepare(sql).run();
          }
          db.pragma(`user_version = ${step.toVersion}`);
        });
        tx();
      } catch (err) {
        return {
          ok: false,
          code: 'DB_ERROR',
          message: `迁移到 v${step.toVersion} 失败(已回滚,停留在 v${last}):${err instanceof Error ? err.message : String(err)}`,
        };
      }
      last = step.toVersion;
    }
    return { ok: true, fromVersion: current, toVersion: last };
  }

  function readUserVersion(db: SqliteDatabase): number {
    const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    return Number(row?.user_version ?? 0);
  }

  async function backupDatabase(dbPath: string, destAbs: string): Promise<LibraryDbResult<{ backedUp: true }>> {
    const db = requireOpen(dbPath);
    if (!db) return { ok: false, code: 'DB_NOT_OPEN', message: '数据库未打开(先 db.open)' };
    try {
      await db.backup(destAbs);
      return { ok: true, backedUp: true };
    } catch (err) {
      return { ok: false, code: 'DB_ERROR', message: err instanceof Error ? err.message : String(err) };
    }
  }

  function checkDatabase(dbPath: string): LibraryDbResult<{ ok_check: boolean; detail: string }> {
    const db = requireOpen(dbPath);
    if (!db) return { ok: false, code: 'DB_NOT_OPEN', message: '数据库未打开(先 db.open)' };
    try {
      const rows = db.prepare('PRAGMA quick_check').all() as Array<{ quick_check?: string }>;
      const first = rows[0]?.quick_check ?? 'unknown';
      return { ok: true, ok_check: first === 'ok', detail: String(first) };
    } catch (err) {
      return { ok: false, code: 'DB_ERROR', message: err instanceof Error ? err.message : String(err) };
    }
  }

  return {
    openDatabase,
    closeDatabase,
    closeAll,
    closeAllStrict() {
      for (const db of unfinished) { db.close(); unfinished.delete(db); }
      for (const [file, db] of Object.entries(open)) {
        db.close();
        delete open[file];
      }
    },
    execStatement,
    batch,
    migrate,
    backupDatabase,
    checkDatabase,
    readUserVersion: (dbPath: string) => {
      const db = requireOpen(dbPath);
      return db ? readUserVersion(db) : null;
    },
  };
}

function normalizeArgs(params: unknown): unknown[] {
  if (params === undefined || params === null) return [];
  if (Array.isArray(params)) return params;
  return [params];
}
