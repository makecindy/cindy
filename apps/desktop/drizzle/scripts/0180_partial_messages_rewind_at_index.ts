import type Database from 'better-sqlite3';

function run(db: Database.Database): void {
  const columns = db.prepare('SELECT name FROM pragma_table_info(?)').all('messages') as Array<{ name: string }>;
  if (!columns.some(column => column.name === 'rewind_at')) return;
  db.exec('DROP INDEX IF EXISTS `idx_messages_rewind_at`');
  db.exec('CREATE INDEX `idx_messages_rewind_at` ON `messages` (`rewind_at`) WHERE "messages"."rewind_at" IS NOT NULL');
}

module.exports = { run };
