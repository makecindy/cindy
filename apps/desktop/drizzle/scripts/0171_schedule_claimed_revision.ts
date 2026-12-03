import type Database from 'better-sqlite3';

function run(db: Database.Database): void {
  const columns = db.prepare('PRAGMA table_info(schedules)').all() as Array<{ name: string }>;
  if (!columns.length) return;
  if (!columns.some(column => column.name === 'claimed_revision')) {
    db.exec('ALTER TABLE schedules ADD COLUMN claimed_revision INTEGER');
  }
  if (!columns.some(column => column.name === 'claimed_at')) {
    db.exec('ALTER TABLE schedules ADD COLUMN claimed_at INTEGER');
  }
}

module.exports = { run };
