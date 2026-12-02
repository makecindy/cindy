import type Database from 'better-sqlite3';

function run(db: Database.Database): void {
  const columns = db.prepare('PRAGMA table_info(schedules)').all() as Array<{ name: string }>;
  if (columns.length && !columns.some(column => column.name === 'max_concurrency')) {
    db.exec('ALTER TABLE schedules ADD COLUMN max_concurrency INTEGER DEFAULT 1 NOT NULL');
  }
}

module.exports = { run };
