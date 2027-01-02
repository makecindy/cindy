export function isSqliteLockContention(error) {
  if (!error || typeof error !== 'object') return false;
  const errcode = 'errcode' in error && typeof error.errcode === 'number' ? error.errcode & 255 : undefined;
  if (errcode === 5 || errcode === 6) return true;
  const code = 'code' in error ? String(error.code) : '';
  if ([
    'SQLITE_BUSY',
    'SQLITE_LOCKED',
    'SQLITE_BUSY_SNAPSHOT',
    'SQLITE_BUSY_RECOVERY',
    'SQLITE_BUSY_TIMEOUT',
    '5',
    '6',
  ].includes(code)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /database is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(message);
}

export function createSqliteExclusiveFileLock(lockPath, openDatabase) {
  let database = null;

  const closeQuietly = (handle) => {
    try {
      handle.exec('ROLLBACK');
    } catch {
    }
    try {
      handle.close();
    } catch {
    }
  };

  return {
    tryAcquire() {
      if (database) return true;
      let handle = null;
      try {
        handle = openDatabase(lockPath);
        handle.pragma('journal_mode = DELETE');
        handle.pragma('busy_timeout = 0');
        handle.exec('BEGIN EXCLUSIVE');
        handle.exec('CREATE TABLE IF NOT EXISTS ownership_lock (id INTEGER PRIMARY KEY NOT NULL)');
        database = handle;
        return true;
      } catch (error) {
        if (handle) closeQuietly(handle);
        if (isSqliteLockContention(error)) return false;
        throw error;
      }
    },
    release() {
      if (!database) return;
      closeQuietly(database);
      database = null;
    },
    isHeld() {
      return database !== null;
    },
  };
}
