import type Database from 'better-sqlite3';

function run(db: Database.Database): void {
  const columns = db.prepare('SELECT name FROM pragma_table_info(?)').all('ghost_cards') as Array<{ name: string }>;
  if (!columns.some(column => column.name === 'session_id')) return;
  db.exec('CREATE INDEX IF NOT EXISTS `ghost_cards_session_id_idx` ON `ghost_cards` (`session_id`)');
}

module.exports = { run };
