import type Database from 'better-sqlite3';

// 持续运行生命周期（变更 1）：schedules 两列 + schedule_leases 租约表。
// 新表 DDL 在同名 .sql（IF NOT EXISTS，幂等）；这里只做对既有 schedules 表的
// 加列，历史库缺表时安静返回（与 0156 同款守卫，replay 到精简 fixture 不炸）。
function run(db: Database.Database): void {
  const columns = db.prepare('PRAGMA table_info(schedules)').all() as Array<{ name: string }>;
  if (columns.length === 0) return;

  const names = new Set(columns.map(column => column.name));
  if (!names.has('lifecycle')) {
    db.exec("ALTER TABLE schedules ADD COLUMN lifecycle TEXT DEFAULT 'oneshot' NOT NULL");
  }
  if (!names.has('resident_config')) {
    db.exec('ALTER TABLE schedules ADD COLUMN resident_config TEXT');
  }
}

module.exports = { run };
