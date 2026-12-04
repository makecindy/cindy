import type Database from 'better-sqlite3';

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
