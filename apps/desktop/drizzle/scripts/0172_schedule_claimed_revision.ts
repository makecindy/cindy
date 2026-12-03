import type Database from 'better-sqlite3';

function run(db: Database.Database): void {
  const scheduleColumns = db.prepare('PRAGMA table_info(schedules)').all() as Array<{ name: string }>;
  if (scheduleColumns.length) {
    if (!scheduleColumns.some(column => column.name === 'claimed_revision')) {
      db.exec('ALTER TABLE schedules ADD COLUMN claimed_revision INTEGER');
    }
    if (!scheduleColumns.some(column => column.name === 'claimed_at')) {
      db.exec('ALTER TABLE schedules ADD COLUMN claimed_at INTEGER');
    }
  }
  const runColumns = db.prepare('PRAGMA table_info(schedule_runs)').all() as Array<{ name: string }>;
  if (runColumns.length && !runColumns.some(column => column.name === 'claimed_revision')) {
    db.exec('ALTER TABLE schedule_runs ADD COLUMN claimed_revision INTEGER');
  }
}

module.exports = { run };
