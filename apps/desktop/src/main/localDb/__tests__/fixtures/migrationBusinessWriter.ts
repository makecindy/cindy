import Database from 'better-sqlite3';

const [file, scenario] = process.argv.slice(2);
const db = new Database(file);
process.once('disconnect', () => {
  if (db.inTransaction) db.exec('ROLLBACK');
  db.close();
});

db.transaction(() => {
  db.prepare('INSERT INTO messages VALUES (?, ?)').run('b', 'second committed');
  if (scenario === 'automatic') {
    db.exec('INSERT INTO payloads VALUES (zeroblob(6 * 1024 * 1024))');
  }
})();
if (scenario !== 'automatic') db.pragma('wal_checkpoint(TRUNCATE)');
if (scenario !== 'uncontended') {
  db.exec('BEGIN IMMEDIATE');
  db.prepare('INSERT INTO messages VALUES (?, ?)').run('c', 'never committed');
}
process.send!('ready');
