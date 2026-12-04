import type Database from 'better-sqlite3';

/**
 * 0174 — 在团队记录上保存显式指定的 Worker 权限。
 *
 * 只记录 start_team 明确选择的 auto / bypassPermissions，老团队保持 null。
 * 用 PRAGMA 守卫补齐这一列：列已存在则 no-op，legacy 测试库没有 orca_teams 表时也保持安全。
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
  if (!tableExists(db, 'orca_teams')) return;
  if (!columnNames(db, 'orca_teams').has('worker_permission_mode')) {
    db.exec('ALTER TABLE orca_teams ADD COLUMN worker_permission_mode text');
  }
}

module.exports = { run };
