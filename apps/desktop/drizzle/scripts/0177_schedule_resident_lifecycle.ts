import type Database from 'better-sqlite3';

function run(db: Database.Database): void {
  const columns = db.prepare('PRAGMA table_info(schedules)').all() as Array<{ name: string }>;
  if (!columns.length) return;
  const existing = new Set(columns.map((column) => column.name));
  if (!existing.has('lifecycle')) {
    db.exec("ALTER TABLE schedules ADD COLUMN lifecycle TEXT DEFAULT 'oneshot' NOT NULL");
  }
  if (!existing.has('resident_config')) {
    db.exec('ALTER TABLE schedules ADD COLUMN resident_config TEXT');
  }
}

module.exports = { run };
