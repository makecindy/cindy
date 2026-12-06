import type Database from 'better-sqlite3';

function run(db: Database.Database): void {
  const columns = db.prepare('PRAGMA table_info(schedules)').all() as Array<{ name: string }>;
  if (columns.length && !columns.some(column => column.name === 'group_delivery')) {
    db.exec('ALTER TABLE schedules ADD COLUMN group_delivery TEXT');
  }
}

module.exports = { run };
