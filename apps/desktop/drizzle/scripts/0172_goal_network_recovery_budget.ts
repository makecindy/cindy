import type Database from 'better-sqlite3';

/**
 * 0172 — 为 Goal 复用已有的 session_goals 行持久化断网恢复预算。
 *
 * 断网等待的首次失败时刻和已确认联网后仍失败的次数原先只在内存里，
 * 重启后会重新获得完整的 24h / 3 次机会。这里用 PRAGMA 守卫补齐两列：
 * 列已存在则 no-op，legacy 测试库没有 session_goals 表时也保持安全。
 */
function tableExists(db: Database.Database, tableName: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName),
  );
}

function columnNames(db: Database.Database, tableName: string): Set<string> {
  return new Set(
    db
      .prepare(`PRAGMA table_info('${tableName}')`)
      .all()
      .map((row) => String((row as { name: unknown }).name)),
  );
}

function run(db: Database.Database): void {
  if (!tableExists(db, 'session_goals')) return;
  const columns = columnNames(db, 'session_goals');
  if (!columns.has('network_first_failed_at')) {
    db.exec('ALTER TABLE session_goals ADD COLUMN network_first_failed_at integer');
  }
  if (!columns.has('network_online_attempts')) {
    db.exec(
      'ALTER TABLE session_goals ADD COLUMN network_online_attempts integer DEFAULT 0 NOT NULL',
    );
  }
}

module.exports = { run };
